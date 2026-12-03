/**
 * The M2 lockfile generator: resolve every `uses:` in the given workflows
 * into a lockfile matching `gh actions-lock`'s dependency DAG
 * (direct + local-composite-expanded pins per workflow, remote-composite
 * transitive closure in per-entry `uses:` lists).
 *
 * Ported from `github/gh-actions-lock` (MIT), primarily:
 *   - internal/resolve/discovery.go — ResolveAllRecursive: the BFS waves,
 *     the path-aware `seen{}` dedup (ghapi.ForActionRef: owner/repo
 *     lowercased, sub-action path and ref preserved; full SHAs lowered on
 *     intake, as internal/pipeline/parse.go lowercaseSHAs does), the depth
 *     cap, CompositeUses, and the missing-action.yml-is-a-leaf rule
 *     (`if yml == "" { continue }`).
 *   - internal/uses/uses.go — Classify: which `uses:` values lock (remote
 *     repository actions); which never get their own lockfile entry (`./…`
 *     local paths, `docker://` images, `${{ }}` expressions, bare `$/…`
 *     self-repository refs — inherently pinned against the running SHA);
 *     and which are backend errors that are never skipped (malformed refs,
 *     `$/…@ref` self-repository values, multiple `@`, a reusable workflow
 *     referenced inside a step). Reusable workflows at the job level are
 *     NOT locked by upstream (workflowfile.go stepUsesNodes: "Job-level
 *     `uses:` calls a reusable workflow, which the lockfile doesn't lock
 *     (#179)") — this library diverges deliberately (supervisor decision)
 *     and pins them at OWNER/REPO@REF (workflow-file path dropped), because
 *     the committed verifyLocalCoverage contract requires such a use to be
 *     covered by an owner/repo@ref entry, and #179 is a writer-scope
 *     limitation, not a format constraint.
 *   - internal/lockfile/state.go Set — writer semantics: entry.ref is the
 *     pin-key ref for symbolic pins; a bare-SHA entry records the
 *     discovered tag, then branch, in its ref field (reverse_lookup.go
 *     ReverseLookup / DiscoverContaining) while the KEY keeps the SHA;
 *     per-entry `uses:` lists are the parent→children edges (self-edges
 *     dropped, sorted, deduped); each workflow's list holds its direct refs
 *     plus the remote actions reached through workspace-local composites
 *     (required by the Actions runner). Maintainer note: the upstream
 *     READER doc comment (actions-lockfile File.Workflows) loosely says
 *     "flat, transitive list" — that disagrees with the writer and the
 *     upstream repository's own committed lockfile; trust the writer and
 *     fixtures, don't "fix" the writer to match the comment.
 *   - internal/resolve/resolver.go — DefaultMaxRecursionDepth = 10, "the
 *     runner's composite action recursion limit".
 *
 * Divergences from the Go CLI, all deliberate and required by this
 * library's shape (YAML-agnostic: the caller supplies raw `uses:` strings,
 * never workflow files):
 *   - In-workflow expression `uses:` are skipped; Go's workflowfile.Parse
 *     aborts the whole workflow, but nothing can pin an expression.
 *   - The CLI narrows imprecise direct refs (v4 → v4.3.1) and rewrites
 *     workflow files on disk; this generator keys every pin by the ref as
 *     written, which is exactly what the Actions backend looks the pin up
 *     by at run time.
 *   - Malformed/oversized fetched action.yml: Go's CompositeUses swallows
 *     the parse error and treats the action as a leaf; here the entry is
 *     still written (Go keeps the dep) but an `invalid-action-yml` WARNING
 *     reports the leaf-ed DAG so the truncation is never silent.
 *   - Cycles: the Go pipeline relies on the reader's LOCKFILE_USES_CYCLE
 *     rejection when the file is read back; resolveLockfile detects the
 *     cycle, emits a `cycle` ERROR finding, and drops the closing
 *     back-edge so the emitted text still parses through this library's
 *     own parse().
 *   - Local composites: the core expands them through the injected
 *     readLocalActionYml hook before root collection. Missing/unreadable
 *     manifests are errors because the runner checks each caller's own pin
 *     list and would reject an incomplete generated lockfile.
 *   - The depth cap: Go aborts the run with "composite action recursion
 *     exceeded max depth N" keeping partial results. resolveLockfile defaults
 *     to an EXPLICIT typed failure now: it throws MaxDepthExceededError
 *     (the cap + the unexpanded frontier pins) rather than paging through
 *     soft warnings. Callers who want Go's keep-partial-results leniency
 *     pass onMaxDepthExceeded: "finding" — then the trip surfaces twice
 *     (one `max-depth-exceeded` WARNING finding per unexpanded frontier pin
 *     for machine consumers, plus a single process.emitWarning call, code
 *     GH_ACTION_LOCK_MAX_DEPTH_EXCEEDED, type "GHActionLock" — the canonical
 *     non-fatal Node notification channel, guarded so the pure core stays
 *     loadable outside Node. No console.*, no throw in that mode).
 */

import type { WorkflowUses } from "../verify-local.ts";
import type { Action } from "../lockfile.ts";
import { isFullSha, indexKey, shortSha } from "../pin.ts";
import { canonicalRef, serialize, type SerializableLockfile } from "../serialize.ts";
import { parseActionRef, parseReusableWorkflowRef } from "../uses.ts";
import { parseActionMeta } from "../action-meta.ts";
import { MaxDepthExceededError } from "../errors.ts";

import { GitHubClientError, type GitHubClient, type RepoIdentity } from "./client.ts";
import { expandLocalCompositeUses, type LocalActionYmlReader } from "../local-composites.ts";

/** What resolveLockfile does when the composite recursion cap trips. */
export type MaxDepthPolicy = "error" | "finding";

/** gh-actions-lock resolver.go DefaultMaxRecursionDepth (10): the runner's composite recursion limit. */
export const DEFAULT_MAX_RECURSION_DEPTH = 10;
/** Bounded parallel resolver calls (same default width as verify-pins.ts). */
export const DEFAULT_RESOLVE_CONCURRENCY = 5;
/** process.emitWarning code used when the composite recursion cap trips. */
export const MAX_DEPTH_EXCEEDED_WARNING_CODE = "GH_ACTION_LOCK_MAX_DEPTH_EXCEEDED";
/** process.emitWarning type (warning name) used when the cap trips. */
export const MAX_DEPTH_EXCEEDED_WARNING_TYPE = "GHActionLock";

/** Machine-readable finding kinds (open string union: new kinds may appear). */
export type ResolveLockfileFindingKind =
  /** The named ref does not exist / resolves to no commit (RefNotFoundError wording). */
  | "ref-unresolvable"
  /** The repository is missing or invisible, so owner_id/repo_id are unknown; entry omitted. */
  | "identity-missing"
  /**
   * Reserved but never emitted: an action.yml fetch miss is a leaf action
   * (discovery.go `if yml == "" { continue }`), and reusable workflows
   * legitimately have no action metadata. Kept in the vocabulary so a
   * consumer can name the case if this library ever changes that rule.
   */
  | "action-yml-missing"
  /** Fetched action.yml is malformed or oversized: leaf-ed entry, still written (Go degrades silently). */
  | "invalid-action-yml"
  /** A uses-cycle in the resolved DAG; the closing back-edge is dropped so the text still parses. */
  | "cycle"
  /** A bare-SHA pin with no discoverable tag or branch: the own-SHA entry the Actions backend rejects. */
  | "no-symbolic-ref"
  /** Transport/HTTP failure (retryable); the pin entry is omitted, never written partially. */
  | "network"
  /** The BFS depth cap tripped; entries beyond the cap are omitted (finding + process.emitWarning). */
  | "max-depth-exceeded"
  /** A `uses:` value the backend rejects (uses.Classify Invalid); never skipped. */
  | "invalid-uses"
  /** A `$/…@ref` self-repository reference, invalid everywhere (SelfRepositoryRefHasVersion). */
  | "invalid-self-repository-ref"
  /** `./…` use inside a remote composite: not followed (CompositeLocalPathError). */
  | "composite-local"
  /** A workspace-local composite could not be read/expanded; writing would omit runner dependencies. */
  | "local-action-unresolved"
  /** Escape hatch so consumers can match unknown kinds defensively. */
  | (string & {});

export type ResolveLockfileSeverity = "error" | "warning";

/** One finding from resolution; ordering is deterministic regardless of transport timing. */
export interface ResolveLockfileFinding {
  /** Which rule fired (see ResolveLockfileFindingKind). */
  readonly kind: ResolveLockfileFindingKind;
  /** "error" findings make ResolveLockfileResult.ok false; warnings do not. */
  readonly severity: ResolveLockfileSeverity;
  /** The canonical pin key the finding is about, when it is about one. */
  readonly pinKey?: string;
  /** The workflow path the finding is about; omitted for repo-level findings. */
  readonly workflowPath?: string;
  /** Human-facing description; the Go analog is named per kind above. */
  readonly message: string;
  /** Suggested fix, ported from the Go reference where one exists. */
  readonly remediation?: string;
  /** True when GitHub never answered and a retry may clear it. */
  readonly retryable?: boolean;
  /** The underlying GitHubClientError for network-kind findings. */
  readonly cause?: unknown;
}

/** The injected transport the generator needs: a GitHubClient plus action.yml access. */
export interface LockfileResolver extends GitHubClient {
  /** Read a workspace-local composite manifest for per-workflow expansion. */
  readonly readLocalActionYml?: LocalActionYmlReader;
  /**
   * Fetch repo-root action.yml (or action.yaml) text at `ref` — the
   * resolver always passes the resolved COMMIT, never a moving ref
   * (discovery.go FetchRef). undefined on a definitive miss (404/422).
   */
  fetchActionYml(owner: string, repo: string, ref: string): Promise<string | undefined>;
  /**
   * Fetch a sub-action's manifest path (e.g. "save" for
   * actions/cache/save@v4), which lives at {path}/action.yml — the GraphQL
   * query's ymlPath. Optional: without it sub-action manifests are
   * approximated by the repo-root manifest and remote uses declared only
   * in sub-action files may be missed.
   */
  fetchActionYmlAt?(owner: string, repo: string, path: string, ref: string): Promise<string | undefined>;
  /**
   * Reverse lookup for bare-SHA pins (reverse_lookup.go DiscoverContaining,
   * tags before branches): the tag naming this commit, or undefined when
   * the method is absent or the lookup misses. Never called for symbolic refs.
   */
  findTagForCommit?(owner: string, repo: string, sha: string): Promise<string | undefined>;
  /** The branch naming this commit (DiscoverContaining's branch phase), or undefined. */
  findBranchForCommit?(owner: string, repo: string, sha: string): Promise<string | undefined>;
}

export interface ResolveLockfileOptions {
  /**
   * BFS depth cap: how many composite nesting levels are resolved
   * (Go's MaxRecursionDepth). Default DEFAULT_MAX_RECURSION_DEPTH (10);
   * 0 resolves direct pins only. A trip is never silent — see the module
   * doc for the dual warning delivery.
   */
  readonly maxDepth?: number;
  /**
   * Behavior when the recursion cap trips. "error" (default): throw a typed
   * MaxDepthExceededError carrying the cap and the unexpanded frontier pins —
   * an explicit failure, nothing partial escapes. "finding": Go-style leniency —
   * keep partial results and surface the trip as max-depth-exceeded WARNING
   * findings plus one process.emitWarning. Default "error".
   */
  readonly onMaxDepthExceeded?: MaxDepthPolicy;
  /** Bounded parallel resolver calls; default 5, minimum 1. */
  readonly concurrency?: number;
  /** Home GitHub instance for serialize(); defaults to "github.com". Entries stay on the home host. */
  readonly homeHost?: string;
}

/** The generation result: findings plus the byte-deterministic lockfile text. */
export interface ResolveLockfileResult {
  /** True when no finding carries severity "error" (warnings do not block). */
  readonly ok: boolean;
  /** The assembled lockfile, the shape serialize() consumes. */
  readonly lockfile: SerializableLockfile;
  /** serialize(lockfile, { homeHost }) with the standard header on. */
  readonly text: string;
  /** Findings sorted by (workflowPath, pinKey, kind). */
  readonly findings: readonly ResolveLockfileFinding[];
}

// ── internal shapes ───────────────────────────────────────────────────────────

/** One graph visit: a ref as written, at a granular sub-action path. */
interface Visit {
  readonly owner: string;
  readonly repo: string;
  /** Sub-action path ("" for the repo root); visited identity, not pin identity. */
  readonly path: string;
  /** Ref as written, full SHAs lowered on intake (lowercaseSHAs parity). */
  readonly ref: string;
}

interface Pending extends Visit {
  /**
   * Manifest fetch ref: the parent's commit for `$/…` sibling visits (same
   * tarball, discovery.go FetchRef), "" to resolve ref → commit first.
   */
  readonly fetchRef: string;
  /** First workflow path that reached this pin (finding attribution). */
  readonly workflowPath: string | undefined;
}

/** One wave item's resolution result. */
interface Outcome {
  readonly pending: Pending;
  readonly ok: boolean;
  /** Canonical pin key (OWNER/REPO@REF), even when the resolution failed. */
  readonly pinKey: string;
  /** Resolved commit hex, present on success. */
  readonly commit?: string;
  /** Entry data on success; uses are filled by the writer. */
  readonly action?: Action;
  /** Composite step uses (raw strings) when the manifest parsed as composite. */
  readonly manifestUses?: readonly string[];
}

/** ghapi.ForActionRef keying: lowercased owner/repo, path and ref preserved. */
function visitKey(v: Visit): string {
  return `${v.owner.toLowerCase()}/${v.repo.toLowerCase()}|${v.path}|${v.ref}`;
}

/** Pin key at runner-download granularity (canonical OWNER/REPO@REF; SHA already lowered). */
function pinKeyOf(v: Visit): string {
  return indexKey(v.owner, v.repo, v.ref);
}

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** uses.go Classify problem strings, for the error findings' messages. */
const problemMalformed = "is not an action reference the Actions backend accepts";
const problemExtraAt = "has more than one @; the Actions backend expects {owner}/{repo}[/path]@ref";
const problemStepWF =
  "is a reusable workflow; reusable workflows should be referenced at the top-level `jobs.<job_id>.uses` key, not within steps";

function countAt(s: string): number {
  let n = 0;
  for (const c of s) if (c === "@") n++;
  return n;
}

function isNetworkError(e: unknown): boolean {
  return e instanceof GitHubClientError && (e.code === "http" || e.code === "network");
}

/** Bounded worker pool (same idiom as verify-pins.ts). */
async function runPool<T>(items: readonly T[], width: number, work: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const workers: Promise<void>[] = [];
  const n = Math.max(1, Math.min(width, items.length));
  for (let w = 0; w < n; w++) {
    workers.push(
      (async () => {
        for (;;) {
          const i = next++;
          if (i >= items.length) return;
          await work(items[i]!, i);
        }
      })(),
    );
  }
  await Promise.all(workers);
}

// ── main entry point ──────────────────────────────────────────────────────────

/**
 * Generate a lockfile from the workflows' raw `uses:` strings: BFS from
 * each workflow's remote uses through composite action manifests, emitting
 * the per-entry DAG exactly as `gh actions-lock` writes it.
 *
 * Deterministic regardless of transport timing: every wave's results are
 * re-ordered to the wave's queue order before children are enqueued, and
 * findings are sorted by (workflowPath, pinKey, kind) at the end.
 */
export async function resolveLockfile(
  workflows: readonly WorkflowUses[],
  resolver: LockfileResolver,
  opts: ResolveLockfileOptions = {},
): Promise<ResolveLockfileResult> {
  const maxDepth = Math.max(0, opts.maxDepth ?? DEFAULT_MAX_RECURSION_DEPTH);
  const concurrency = Math.max(1, opts.concurrency ?? DEFAULT_RESOLVE_CONCURRENCY);
  const findings: ResolveLockfileFinding[] = [];
  const pushFinding = (f: ResolveLockfileFinding): void => {
    findings.push(f);
  };

  // Coalesced single-flight caches (ghapi singleflight / State.lookupIDs):
  // at most one in-flight transport call per identity, shared across waves.
  const calls = new Map<string, Promise<unknown>>();
  const coalesce = <T>(key: string, mk: () => Promise<T>): Promise<T> => {
    let p = calls.get(key);
    if (p === undefined) {
      p = mk();
      calls.set(key, p);
      (p as Promise<unknown>).catch(() => undefined);
    }
    return p as Promise<T>;
  };
  const identityOf = (owner: string, repo: string): Promise<RepoIdentity | undefined> =>
    coalesce(`i|${owner.toLowerCase()}/${repo.toLowerCase()}`, () => resolver.repoIdentity(owner, repo));
  const tagOf = (owner: string, repo: string, sha: string): Promise<string | undefined> => {
    const fn = resolver.findTagForCommit;
    return fn === undefined
      ? Promise.resolve(undefined)
      : coalesce(`t|${owner.toLowerCase()}/${repo.toLowerCase()}|${sha.toLowerCase()}`, () =>
          fn.call(resolver, owner, repo, sha),
        );
  };
  const branchOf = (owner: string, repo: string, sha: string): Promise<string | undefined> => {
    const fn = resolver.findBranchForCommit;
    return fn === undefined
      ? Promise.resolve(undefined)
      : coalesce(`b|${owner.toLowerCase()}/${repo.toLowerCase()}|${sha.toLowerCase()}`, () =>
          fn.call(resolver, owner, repo, sha),
        );
  };

  // A local composite contributes its reachable remote actions to EACH
  // caller's own pin list. This must happen before root collection and before
  // any output is considered writable; unresolved local manifests are errors.
  const expanded = await expandLocalCompositeUses(workflows, {
    readLocalActionYml: resolver.readLocalActionYml,
    maxDepth,
    onMaxDepthExceeded: opts.onMaxDepthExceeded ?? "error",
  });
  findings.push(...expanded.findings);

  return resolveLockfileRun(expanded.workflows, resolver, {
    maxDepth,
    maxDepthPolicy: opts.onMaxDepthExceeded ?? "error",
    concurrency,
    homeHost: opts.homeHost,
    findings,
    pushFinding,
    identityOf,
    tagOf,
    branchOf,
  });
}

/** Second stage, split off so the long multi-phase body stays readable. */
interface RunContext {
  maxDepth: number;
  maxDepthPolicy: MaxDepthPolicy;
  concurrency: number;
  homeHost: string | undefined;
  findings: ResolveLockfileFinding[];
  pushFinding: (f: ResolveLockfileFinding) => void;
  identityOf: (owner: string, repo: string) => Promise<RepoIdentity | undefined>;
  tagOf: (owner: string, repo: string, sha: string) => Promise<string | undefined>;
  branchOf: (owner: string, repo: string, sha: string) => Promise<string | undefined>;
}

async function resolveLockfileRun(
  workflows: readonly WorkflowUses[],
  resolver: LockfileResolver,
  ctx: RunContext,
): Promise<ResolveLockfileResult> {
  const { maxDepth, maxDepthPolicy, concurrency, pushFinding, identityOf, tagOf, branchOf, findings } = ctx;

  // ── root collection: classify each workflow's raw uses (ExtractActionRefs / Classify) ──

  /** workflow path → direct pin keys (deduped; written sorted). */
  const directLists = new Map<string, Set<string>>();
  for (const wf of workflows) {
    if (!directLists.has(wf.path)) directLists.set(wf.path, new Set<string>());
  }

  // seen{} is filled at wave assembly, exactly like discovery.go's
  // loop (`if !seen[key] { seen[key] = true; toResolve = append(...) }`);
  // root collection only dedups its own queue here.
  const seen = new Set<string>();
  const queued = new Set<string>();
  let pending: Pending[] = [];
  const queueRoot = (v: Visit, workflowPath: string): void => {
    const k = visitKey(v);
    if (queued.has(k)) return;
    queued.add(k);
    pending.push({ ...v, fetchRef: "", workflowPath });
  };

  for (const wf of workflows) {
    const direct = directLists.get(wf.path)!;
    for (const raw of wf.uses) {
      // Classify order (uses.go): empty, local, docker, expression,
      // self-repository, multi-@; then parseActionRef / parseReusableWorkflowRef.
      const v = raw.trim();
      if (v === "") continue;
      // Local composites were expanded above. Any remaining ./ path is a
      // local reusable workflow, which has no lockfile dependency entry.
      if (v.startsWith("./")) continue;
      if (v.startsWith("docker://")) continue; // images are out of scope (uses.Image)
      if (v.includes("${")) continue; // run-time value; nothing can pin it — see module doc
      if (v.startsWith("$/")) {
        // Bare `$/…` is inherently pinned against the running ref; `@ref` is invalid.
        if (v.includes("@")) {
          pushFinding({
            kind: "invalid-self-repository-ref",
            severity: "error",
            workflowPath: wf.path,
            message: `self repository actions must not carry an @ref: ${v}`,
            remediation: "drop the `@ref` suffix — `$/…` always resolves to the running ref",
          });
        }
        continue;
      }
      if (countAt(v) > 1) {
        pushFinding({
          kind: "invalid-uses",
          severity: "error",
          workflowPath: wf.path,
          message: `uses: ${v} ${problemExtraAt}`,
        });
        continue;
      }
      const action = parseActionRef(v);
      if (action !== undefined) {
        const visit: Visit = { owner: action.owner, repo: action.repo, path: action.path, ref: canonicalRef(action.ref) };
        direct.add(pinKeyOf(visit));
        queueRoot(visit, wf.path);
        continue;
      }
      const reusable = parseReusableWorkflowRef(v);
      if (reusable !== undefined) {
        // Supervisor-approved divergence from upstream #179: pin remote
        // reusable workflow calls at OWNER/REPO@REF (workflow-file path
        // dropped), matching the committed verifyLocalCoverage contract.
        const visit: Visit = { owner: reusable.owner, repo: reusable.repo, path: "", ref: canonicalRef(reusable.ref) };
        direct.add(pinKeyOf(visit));
        queueRoot(visit, wf.path);
        continue;
      }
      pushFinding({
        kind: "invalid-uses",
        severity: "error",
        workflowPath: wf.path,
        message: `uses: ${v} ${problemMalformed}`,
      });
    }
  }
  pending.sort((a, b) => compareKeys(visitKey(a), visitKey(b)));

  // ── BFS over composite manifests (ResolveAllRecursive) ──

  const entries = new Map<string, Action>();
  const childEdges = new Map<string, Set<string>>();
  const outcomes: Outcome[] = [];

  const resolvePending = async (p: Pending): Promise<Outcome> => {
    const pinKey = pinKeyOf(p);
    const nwo = `${p.owner}/${p.repo}`;
    const fail = (f: ResolveLockfileFinding): Outcome => {
      pushFinding(f);
      return { pending: p, ok: false, pinKey };
    };

    // Identity first: without owner_id/repo_id the entry cannot be written
    // (State.Set hard-fails lookupIDs; we degrade per-ref instead).
    let identity: RepoIdentity | undefined;
    try {
      identity = await identityOf(p.owner, p.repo);
    } catch (cause) {
      return fail(networkFinding(pinKey, p, cause));
    }
    if (identity === undefined) {
      return fail({
        kind: "identity-missing",
        severity: "error",
        pinKey,
        workflowPath: p.workflowPath,
        message: `resolving repo IDs: ${nwo} is missing or not visible to this token`,
        remediation: "if the repository moved or was deleted, update `uses:` and rerun",
      });
    }

    // Ref → commit; a `$/…` sibling visit carries its parent's commit (same tarball).
    let commit: string;
    if (p.fetchRef !== "") {
      commit = p.fetchRef;
    } else {
      let resolved;
      try {
        resolved = await resolver.resolveRef(p.owner, p.repo, p.ref);
      } catch (cause) {
        return fail(networkFinding(pinKey, p, cause));
      }
      if (resolved === undefined) {
        // graphql_action_files.go parseActionFileResponse RefNotFoundError wording.
        let message: string;
        if (isFullSha(p.ref)) {
          message = `commit ${shortSha(p.ref)} does not exist or is not reachable in ${nwo}`;
        } else if (/^[0-9a-fA-F]+$/.test(p.ref)) {
          message = `version "${p.ref}" does not resolve — if this is a commit, use the full 40-character SHA`;
        } else {
          message = `version "${p.ref}" does not exist`;
        }
        return fail({
          kind: "ref-unresolvable",
          severity: "error",
          pinKey,
          workflowPath: p.workflowPath,
          message,
          remediation: `point \`uses:\` at a tag or branch that exists in ${nwo}, or remove the pin`,
        });
      }
      if (resolved.commit === "") {
        return fail({
          kind: "ref-unresolvable",
          severity: "error",
          pinKey,
          workflowPath: p.workflowPath,
          message: `ref ${p.ref} of ${nwo} does not point at a commit; the Actions backend will reject this pin`,
          remediation: "point `uses:` at a tag or branch that exists, then rerun",
        });
      }
      commit = resolved.commit;
    }

    // Manifest, always at the COMMIT, never a moving ref (discovery.go FetchRef).
    const atCommit = canonicalRef(commit);
    let manifest: string | undefined;
    try {
      manifest =
        p.path === ""
          ? await resolver.fetchActionYml(p.owner, p.repo, atCommit)
          : await (resolver.fetchActionYmlAt !== undefined
              ? resolver.fetchActionYmlAt(p.owner, p.repo, p.path, atCommit)
              : resolver.fetchActionYml(p.owner, p.repo, atCommit));
    } catch (cause) {
      if (isNetworkError(cause)) return fail(networkFinding(pinKey, p, cause));
      // e.g. FetchGitHubClient's transport-level 1 MiB guard: definitively
      // unusable, but not a transport failure. CompositeUses swallows this
      // as a leaf; we keep the entry (Go keeps the dep) and warn.
      pushFinding({
        kind: "invalid-action-yml",
        severity: "warning",
        pinKey,
        workflowPath: p.workflowPath,
        message: `action.yml for ${pinKey} is not usable: ${String((cause as Error | undefined)?.message ?? cause)}`,
        remediation: "the dependency DAG stops at this entry; fix the action's metadata upstream",
      });
      manifest = undefined;
    }

    let manifestUses: readonly string[] | undefined;
    if (manifest !== undefined) {
      try {
        const meta = parseActionMeta(manifest);
        if ("invalid" in meta) {
          // Go: CompositeUses returns no uses on a parse failure; warn here.
          pushFinding({
            kind: "invalid-action-yml",
            severity: "warning",
            pinKey,
            workflowPath: p.workflowPath,
            message: `action.yml for ${pinKey} is not valid action metadata: ${meta.reason}`,
            remediation: "the dependency DAG stops at this entry; fix the action's metadata upstream",
          });
        } else if (meta.composite) {
          manifestUses = meta.uses;
        }
      } catch (cause) {
        // LOCKFILE_ACTION_META_TOO_LARGE slipping past a transport guard.
        pushFinding({
          kind: "invalid-action-yml",
          severity: "warning",
          pinKey,
          workflowPath: p.workflowPath,
          message: `action.yml for ${pinKey} is not usable: ${String((cause as Error | undefined)?.message ?? cause)}`,
          remediation: "the dependency DAG stops at this entry; fix the action's metadata upstream",
        });
      }
    }
    // manifest === undefined: a missing action.yml is a leaf action
    // (discovery.go `if yml == "" { continue }`); no finding.

    // Entry ref (state.go Set): symbolic pins record the ref as written;
    // bare-SHA pins record the discovered tag, then branch (ReverseLookup).
    let entryRef: string;
    if (isFullSha(p.ref)) {
      const sha = canonicalRef(p.ref);
      let tag: string | undefined;
      let branch: string | undefined;
      try {
        tag = await tagOf(p.owner, p.repo, sha);
        if (tag === undefined) branch = await branchOf(p.owner, p.repo, sha);
      } catch (cause) {
        pushFinding(networkFinding(pinKey, p, cause));
      }
      if (tag === undefined && branch === undefined) {
        // No symbolic ref: the entry keeps the SHA as its ref, an own-SHA
        // entry the Actions backend rejects (OwnSHAEntries / RecordsOwnSHA).
        pushFinding({
          kind: "no-symbolic-ref",
          severity: "warning",
          pinKey,
          workflowPath: p.workflowPath,
          message: `lock entry for ${pinKey} records ref ${shortSha(sha)}, a commit SHA rather than the tag or branch it was taken from; the Actions backend rejects this pin`,
          remediation:
            "pin `uses:` at the tag or branch this commit came from (find it in the upstream repository), then rerun",
        });
      }
      entryRef = tag ?? branch ?? sha;
    } else {
      entryRef = p.ref;
    }

    const algo = commit.length === 64 ? "sha256" : "sha1"; // dep.Dependency.HashAlgoOrDetect
    return {
      pending: p,
      ok: true,
      pinKey,
      commit: atCommit,
      action: {
        ref: entryRef,
        commit: `${algo}-${atCommit}`,
        owner_id: identity.ownerId,
        repo_id: identity.repoId,
      },
      manifestUses,
    };
  };

  let depth = 0;
  while (pending.length > 0) {
    if (depth >= maxDepth) {
      // resolver.go: "composite action recursion exceeded max depth %d".
      // Default policy: an explicit, typed failure — never partial results.
      // "finding": operator steering — never silent — findings + emitWarning.
      const frontierKeys = [...new Set(pending.map((p) => pinKeyOf(p)))].sort(compareKeys);
      if (maxDepthPolicy === "error") {
        throw new MaxDepthExceededError(maxDepth, frontierKeys);
      }
      for (const pinKey of frontierKeys) {
        const first = pending.find((p) => pinKeyOf(p) === pinKey)!;
        pushFinding({
          kind: "max-depth-exceeded",
          severity: "warning",
          pinKey,
          workflowPath: first.workflowPath,
          message: `composite action recursion exceeded max depth ${maxDepth} at ${pinKey}; entries beyond the cap are omitted`,
          remediation: "raise opts.maxDepth if the DAG is legitimately deeper, or audit the pin for cycle-like structure",
        });
      }
      emitMaxDepthWarning(frontierKeys, maxDepth);
      break; // halt the walk with the partial results (Go keeps allDeps)
    }

    // ResolveAllRecursive wave: dedup by path-aware key, resolve in bounded
    // parallel, then re-order to queue order so everything downstream is
    // completion-order independent.
    const wave: Pending[] = [];
    for (const p of pending) {
      if (!seen.has(visitKey(p))) {
        seen.add(visitKey(p));
        wave.push(p);
      }
    }
    if (wave.length === 0) break;

    const waveResults = new Array<Outcome>(wave.length);
    await runPool(wave, concurrency, async (item, index) => {
      waveResults[index] = await resolvePending(item);
    });

    const nextPending: Pending[] = [];
    for (const outcome of waveResults) {
      outcomes.push(outcome);
      if (!outcome.action || outcome.manifestUses === undefined) continue;

      // CompositeUses: classify each step use; nested remote actions become
      // visits AND parent→child edges.
      for (const rawUse of outcome.manifestUses) {
        const use = rawUse.trim();
        if (use === "") continue;
        if (use.startsWith("./")) {
          // CompositeLocalPathError: the path names the runner workspace, not the
          // composite's published tree; never followed or locked upstream.
          pushFinding({
            kind: "composite-local",
            severity: "warning",
            pinKey: outcome.pinKey,
            workflowPath: outcome.pending.workflowPath,
            message: `composite action ${outcome.pinKey} uses local action "${use}", which is not followed`,
          });
          continue;
        }
        if (use.startsWith("$/")) {
          if (use.includes("@")) {
            // InvalidSelfRepositoryRefError.
            pushFinding({
              kind: "invalid-self-repository-ref",
              severity: "error",
              pinKey: outcome.pinKey,
              workflowPath: outcome.pending.workflowPath,
              message: `composite action ${outcome.pinKey} uses self repository reference "${use}" with a forbidden @ref`,
              remediation: "drop the `@ref` suffix — `$/…` always resolves to the running ref",
            });
            continue;
          }
          // Same-tarball sibling: the parent's own repo at its own ref, its
          // manifest fetched at the parent's commit. No parentMap edge —
          // parent and child collapse to one lockfile entry (discovery.go).
          if (outcome.commit === undefined) continue;
          const sibling: Visit = {
            owner: outcome.pending.owner,
            repo: outcome.pending.repo,
            path: use.slice(2),
            ref: outcome.pending.ref,
          };
          nextPending.push({
            ...sibling,
            fetchRef: outcome.commit,
            workflowPath: outcome.pending.workflowPath,
          });
          continue;
        }
        if (use.startsWith("docker://")) continue; // uses.Classify Docker
        if (use.includes("${")) continue; // uses.Classify Expression
        if (countAt(use) > 1) {
          pushFinding({
            kind: "invalid-uses",
            severity: "error",
            pinKey: outcome.pinKey,
            workflowPath: outcome.pending.workflowPath,
            message: `composite action ${outcome.pinKey}: uses: ${use} ${problemExtraAt}`,
          });
          continue;
        }
        const child = parseActionRef(use);
        if (child !== undefined) {
          const visit: Visit = { owner: child.owner, repo: child.repo, path: child.path, ref: canonicalRef(child.ref) };
          const childPinKey = pinKeyOf(visit);
          // Skip the same-tarball self edge; still visit the sub-action.
          if (childPinKey !== outcome.pinKey) recordEdge(childEdges, outcome.pinKey, childPinKey);
          nextPending.push({ ...visit, fetchRef: "", workflowPath: outcome.pending.workflowPath });
          continue;
        }
        // uses.Classify Invalid at step level (problemStepWF / malformed) —
        // MalformedNestedRefError: never skipped, the workflow would lock without it.
        const reusable = parseReusableWorkflowRef(use);
        pushFinding({
          kind: "invalid-uses",
          severity: "error",
          pinKey: outcome.pinKey,
          workflowPath: outcome.pending.workflowPath,
          message: `composite action ${outcome.pinKey}: uses: ${use} ${reusable !== undefined ? problemStepWF : problemMalformed}`,
        });
      }
    }

    pending = nextPending;
    depth++;
  }

  // ── assemble entries (state.go Set: upsert one Action per canonical key) ──

  for (const outcome of outcomes) {
    if (outcome.action !== undefined && !entries.has(outcome.pinKey)) {
      entries.set(outcome.pinKey, outcome.action);
    }
  }

  // Per-entry uses: only children that resolved; self-edges dropped
  // (Set `delete(usesSet, pinKey)`); sorted, deduped.
  const dependencies = new Map<string, Action>();
  for (const [pinKey, action] of entries) {
    const children = [...(childEdges.get(pinKey) ?? [])].filter((child) => child !== pinKey && entries.has(child));
    children.sort(compareKeys);
    const built: Action = { ...action };
    if (children.length > 0) built.uses = children;
    dependencies.set(pinKey, built);
  }

  // ── cycle detection (LOCKFILE_USES_CYCLE parity; the writer never emits cycles) ──

  breakCycles(dependencies, pushFinding);

  // ── workflows: direct pins only (state.go Set directPins) ──

  const workflowOut = new Map<string, string[]>();
  for (const [path, pins] of directLists) {
    const directPins = [...pins].filter((k) => dependencies.has(k)).sort(compareKeys);
    workflowOut.set(path, directPins);
  }

  const lockfile: SerializableLockfile = { dependencies, workflows: workflowOut };
  const text = serialize(lockfile, { homeHost: ctx.homeHost });

  findings.sort(
    (a, b) =>
      compareKeys(a.workflowPath ?? "", b.workflowPath ?? "") ||
      compareKeys(a.pinKey ?? "", b.pinKey ?? "") ||
      compareKeys(a.kind, b.kind),
  );
  const ok = findings.every((f) => f.severity !== "error");
  return { ok, lockfile, text, findings };
}

// ── helpers ───────────────────────────────────────────────────────────────────

/** Record a parent→child edge set entry. */
function recordEdge(childEdges: Map<string, Set<string>>, parent: string, child: string): void {
  let set = childEdges.get(parent);
  if (set === undefined) {
    set = new Set<string>();
    childEdges.set(parent, set);
  }
  set.add(child);
}

/** network finding (checks.Report retryable semantics; cause carries the GitHubClientError). */
function networkFinding(pinKey: string, p: Pending, cause: unknown): ResolveLockfileFinding {
  return {
    kind: "network",
    severity: "error",
    pinKey,
    workflowPath: p.workflowPath,
    retryable: true,
    cause,
    message: `could not resolve ${pinKey}: ${String((cause as Error | undefined)?.message ?? cause)} (retryable)`,
    remediation: "retry once the transport answers; the pin entry is omitted, never written partially",
  };
}

/**
 * process.emitWarning (operator steering): the depth cap also notifies via
 * Node's non-fatal warning channel. Guarded so the pure core stays
 * loadable in non-Node sandboxes; no console.*, no throw.
 */
function emitMaxDepthWarning(pinKeys: readonly string[], maxDepth: number): void {
  if (typeof process !== "undefined" && typeof process.emitWarning === "function") {
    const head = `composite action recursion exceeded max depth ${maxDepth}`;
    const first = pinKeys.slice(0, 3).join(", ");
    const more = pinKeys.length > 3 ? ` (+${pinKeys.length - 3} more)` : "";
    process.emitWarning(`${head} at ${first}${more}; entries beyond the cap are omitted`, {
      code: MAX_DEPTH_EXCEEDED_WARNING_CODE,
      type: MAX_DEPTH_EXCEEDED_WARNING_TYPE,
      detail: `unexpanded pins: ${pinKeys.join(", ")}`,
    });
  }
}

/**
 * Find and remove uses-cycles (three-colour DFS, parity with lockfile.ts
 * detectUsesCycle): the reader rejects any cycle, so the generator drops
 * each closing back-edge and emits one `cycle` error finding per removal.
 * Iterated to a clean graph, so dropping one edge never leaves another
 * cycle emitted as valid text.
 */
function breakCycles(dependencies: Map<string, Action>, pushFinding: (f: ResolveLockfileFinding) => void): void {
  const grey = 1;
  const black = 2;
  const color = new Map<string, number>();
  const removeEdge = (parent: string, child: string): void => {
    const action = dependencies.get(parent);
    if (action === undefined || action.uses === undefined) return;
    action.uses = action.uses.filter((u) => u !== child);
    if (action.uses.length === 0) delete action.uses;
  };

  for (;;) {
    let hit: { parent: string; child: string } | undefined;
    const visit = (key: string): boolean => {
      if (hit !== undefined) return true;
      if (color.get(key) === grey) {
        for (const [parent, action] of dependencies) {
          if ((action.uses ?? []).includes(key)) {
            hit = { parent, child: key };
            return true;
          }
        }
        return false;
      }
      if (color.get(key) === black) return false;
      color.set(key, grey);
      for (const child of [...(dependencies.get(key)?.uses ?? [])]) {
        if (visit(child)) return true;
      }
      color.set(key, black);
      return false;
    };
    for (const key of [...dependencies.keys()].sort(compareKeys)) {
      if (visit(key)) break;
    }
    if (hit === undefined) return;
    const backEdge = hit;
    removeEdge(backEdge.parent, backEdge.child);
    pushFinding({
      kind: "cycle",
      severity: "error",
      pinKey: backEdge.child,
      message: `uses cycle detected at dependency "${backEdge.child}"`,
      remediation:
        "the Actions backend refuses composite action cycles; fix the repository publishing the cycle — the closing edge is dropped here only so the lockfile stays readable",
    });
    color.clear();
  }
}
