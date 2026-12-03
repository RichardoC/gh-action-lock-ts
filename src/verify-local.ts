/**
 * Offline lockfile coverage verification ("verify local"), ported from
 * `github/gh-actions-lock` internal/pipeline/verify_local.go (MIT) and the
 * structural validators it delegates to — internal/pipeline/checks/
 * {run,structural}.go via RunChecks with a nil resolver — plus the
 * own-SHA entry reporting in cmd/gh-actions-lock/verify.go
 * (appendOwnSHAEntryFindings) and internal/lockfile/state.go
 * (OwnSHAEntries / RecordsOwnSHA).
 *
 * Zero-network: the caller supplies the raw `uses:` strings of each
 * workflow (one entry per file, in any mix — remote actions, reusable
 * workflow files, local `./…` actions, `docker://` images, expressions);
 * this module never parses YAML and does no I/O. Every remote `uses:`
 * must be covered by the same lockfile key it is written with: the Actions
 * backend looks a use up by the ref as written, so a tag-keyed entry does
 * not cover a `uses:` naming its commit (and vice versa a SHA-keyed entry
 * requires the use to spell that SHA, in any hex casing — full SHAs are
 * canonicalized to lowercase, per internal/pipeline/parse.go
 * lowercaseSHAs and lockfile.CanonicalRef).
 *
 * Divergence from the Go pipeline: there a malformed `uses:` value aborts
 * the whole workflow as an InvalidWorkflow load error; here each malformed
 * value is reported and the remaining checks still run, because the caller
 * supplies pre-extracted strings rather than files (verify_local.go +
 * internal/pipeline/checks/parsed.go ParsedWorkflow.LoadErr).
 */

import type { Lockfile } from "./lockfile.ts";
import { indexKey, isFullSha, parsePin, shortSha } from "./pin.ts";
import { canonicalRef } from "./serialize.ts";
import { actionRefFullName, parseActionRef, parseReusableWorkflowRef } from "./uses.ts";
import {
  expandLocalCompositeUses,
  type LocalCompositeExpansionOptions,
} from "./local-composites.ts";

/** Machine-readable finding kinds, mirroring checks.Category values. */
export type VerifyLocalFindingKind =
  /** No lockfile entry for a workflow or a `uses:` ref (checks.NotPinned). */
  | "not-pinned"
  /** The workflow (or one `uses:` value) could not be parsed (checks.InvalidWorkflow). */
  | "invalid-workflow"
  /** A `$/…@ref` self repository reference (checks.InvalidSelfRepositoryRef). */
  | "invalid-self-repository-ref"
  /** A bare-SHA `uses:` ref with no symbolic ref (checks.ShaAsRef). */
  | "sha-as-ref"
  /** The workflow's ref differs from the recorded one (checks.RefChanged). */
  | "ref-changed"
  /** A recorded pin no use names by its key (checks.Stale). */
  | "stale"
  /** A workspace-local `./…` action (checks.LocalAction). */
  | "local-action";

export type VerifyLocalSeverity = "error" | "warning";

/** One offline finding. `ok` is false when any finding has severity "error". */
export interface VerifyLocalFinding {
  /** Which rule fired (see VerifyLocalFindingKind). */
  readonly kind: VerifyLocalFindingKind;
  readonly severity: VerifyLocalSeverity;
  /** Workflow file the finding is about; omitted for repo-level findings. */
  readonly workflowPath?: string;
  /** The raw `uses:` string the finding is about, as written in the workflow. */
  readonly uses?: string;
  /** The canonical lockfile pin key (OWNER/REPO@REF) when the finding is about an entry or a use's key. */
  readonly pinKey?: string;
  /** Human-facing description, ported verbatim from the Go reference. */
  readonly message: string;
  /** Suggested fix, ported verbatim from the Go reference. */
  readonly remediation?: string;
}

/** One workflow's raw `uses:` values. Entries appear once per workflow file. */
export interface WorkflowUses {
  /** Repo-relative workflow path, e.g. ".github/workflows/ci.yml". */
  readonly path: string;
  /**
   * Raw `uses:` strings (post-trim spelling up to the caller): remote
   * actions, reusable workflow files, local `./…` paths, `docker://`
   * images, and expressions all appear here and are classified here.
   */
  readonly uses: readonly string[];
}

export interface VerifyLocalResult {
  /** True when no finding carries severity "error" (checks.Report.IsValid). */
  readonly ok: boolean;
  /** Findings per workflow in input order, then repo-level own-SHA entries. */
  readonly findings: readonly VerifyLocalFinding[];
}

// ── uses classification ──────────────────────────────────────────────────────

interface ActionUse {
  readonly owner: string;
  readonly repo: string;
  readonly path: string;
  readonly ref: string;
  readonly raw: string;
}

type UseKind =
  | { t: "remote"; use: ActionUse }
  | { t: "local" }
  | { t: "docker" }
  | { t: "expression" }
  | { t: "self-repository"; badRef: boolean }
  | { t: "malformed" };

/**
 * Trim and classify one raw `uses:` string. The class order mirrors
 * Go's extraction (internal/workflowfile): local paths, docker images,
 * and expressions are collected out-of-band, `$/…` values by
 * ScanSelfRepositoryActions, and anything left over is a remote ref or
 * malformed.
 */
function classifyUse(uses: string): UseKind {
  uses = uses.trim();
  if (uses.startsWith("./")) return { t: "local" };
  if (uses.startsWith("docker://")) return { t: "docker" };
  if (uses.includes("${")) return { t: "expression" };
  // A `$/…` value is always a self repository reference — the prefix is
  // authoritative (workflowfile.IsSelfRepositoryAction), not the charset.
  if (uses.startsWith("$/")) {
    // workflowfile.SelfRepositoryRefHasVersion: a `$/…` value always
    // resolves to the running ref, so any `@ref` suffix is invalid.
    return { t: "self-repository", badRef: uses.includes("@") };
  }
  const action = parseActionRef(uses);
  if (action !== undefined) {
    return { t: "remote", use: { owner: action.owner, repo: action.repo, path: action.path, ref: action.ref, raw: action.raw } };
  }
  const wf = parseReusableWorkflowRef(uses);
  if (wf !== undefined) {
    return { t: "remote", use: { owner: wf.owner, repo: wf.repo, path: wf.path, ref: wf.ref, raw: wf.raw } };
  }
  return { t: "malformed" };
}

// ── workflow key normalization ───────────────────────────────────────────────

/**
 * Lockfile workflow key for a workflow path (workflowfile.KeyFromPath):
 * slash-normalized, `./`-less, dot-segment-cleaned. Exact match against
 * the lockfile's `workflows:` keys decides whether a workflow is tracked.
 */
function workflowKeyOf(path: string): string {
  let cleaned = path.replaceAll("\\", "/");
  while (cleaned.startsWith("./")) cleaned = cleaned.slice(2);
  const out: string[] = [];
  for (const seg of cleaned.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      out.pop();
      continue;
    }
    out.push(seg);
  }
  if (out.length === 0) return cleaned;
  let joined = out.join("/");
  if (cleaned.endsWith("/")) joined += "/";
  return joined;
}

// ── recorded-pin decoding (checks/run.go parseWorkflowDeps) ──────────────────

/** A recorded pin plus the commit digest from the entry's metadata. */
interface LockedPin {
  readonly owner: string;
  readonly repo: string;
  readonly ref: string;
  /** Canonical dependency key as written in the workflow's list. */
  readonly key: string;
}

/**
 * True when a full-SHA key's entry records that same SHA as its ref
 * (lockfile.RecordsOwnSHA): the Actions backend rejects the pin, so a run
 * must re-record the tag or branch the commit came from.
 */
function recordsOwnSha(pinKeyRef: string, actionRef: string | undefined): boolean {
  return isFullSha(pinKeyRef) && actionRef !== undefined && actionRef.toLowerCase() === pinKeyRef.toLowerCase();
}

/** nwoLower (checks/run.go): lowercased "owner/repo", the pin granularity. */
function nwoLower(owner: string, repo: string): string {
  return `${owner.toLowerCase()}/${repo.toLowerCase()}`;
}

/** formatUseName (checks/run.go): lowercase nwo, plus the sub-action path. */
function formatUseName(owner: string, repo: string, path: string): string {
  const s = nwoLower(owner, repo);
  return path !== "" ? `${s}/${path}` : s;
}

// ── own-SHA entry report (verify.go ownSHAEntryFinding) ──────────────────────

/** An entry that records its own SHA as its ref (lockfile.OwnSHAEntry). */
interface OwnShaEntry {
  readonly key: string;
  /** Workflows that list it directly, sorted. */
  readonly workflows: string[];
  /** Entries whose `uses:` reach it, sorted. */
  readonly parents: string[];
  readonly ref: string;
}

/**
 * Every entry that records its own SHA as its ref, sorted by key
 * (internal/lockfile/state.go OwnSHAEntries).
 */
function ownShaEntries(lockfile: Lockfile): OwnShaEntry[] {
  const byKey = new Map<string, OwnShaEntry>();
  for (const [key, action] of lockfile.dependencies) {
    const pin = parsePin(key);
    if (pin !== undefined && recordsOwnSha(pin.ref, action.ref)) {
      byKey.set(key, { key, workflows: [], parents: [], ref: pin.ref });
    }
  }
  if (byKey.size === 0) return [];
  for (const [wf, keys] of lockfile.workflows) {
    for (const key of keys) {
      const e = byKey.get(key);
      if (e !== undefined) (e.workflows as string[]).push(wf);
    }
  }
  for (const [parent, action] of lockfile.dependencies) {
    for (const child of action.uses ?? []) {
      const e = byKey.get(child);
      if (e !== undefined && child !== parent && !(e.parents as string[]).includes(parent)) {
        (e.parents as string[]).push(parent);
      }
    }
  }
  return [...byKey.values()]
    .map((e) => {
      e.workflows.sort();
      e.parents.sort();
      return e;
    })
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

// ── main entry point ─────────────────────────────────────────────────────────

/**
 * Run the offline coverage check: every remote `uses:` ref in every
 * workflow must have a matching lockfile entry, keyed exactly as the use
 * names it. Ported from pipeline.VerifyLocalCoverage (verify_local.go),
 * which calls checks.RunChecks with a nil resolver plus the local-action
 * and self-repository handling, and cmd-level appendOwnSHAEntryFindings.
 */
export function verifyLocalCoverage(
  lockfile: Lockfile,
  workflows: readonly WorkflowUses[],
): VerifyLocalResult {
  const findings: VerifyLocalFinding[] = [];

  // Keys of own-SHA entries already blocked on by a workflow finding
  // (verify.go: covered = error findings' Dependency keys). Only the
  // sha-recorded-ref and stale rules carry an entry identity.
  const blockedEntries = new Set<string>();

  for (const wf of workflows) {
    const wfKey = workflowKeyOf(wf.path);
    const tracked = lockfile.workflows.has(wfKey);

    // parseWorkflowDeps (checks/run.go): decode recorded pins; unparseable
    // ones are dropped silently.
    const depPins: LockedPin[] = [];
    const depIndex = new Map<string, LockedPin>();
    for (const raw of lockfile.workflows.get(wfKey) ?? []) {
      const pin = parsePin(raw);
      if (pin === undefined) continue;
      const lp: LockedPin = { owner: pin.owner, repo: pin.repo, ref: pin.ref, key: raw };
      depPins.push(lp);
      // Full-SHA refs have one spelling in lockfile keys (load-time
      // CanonicalRef in gh-actions-lock's state.go), so fold both cases
      // here; parse() preserves a legacy file's original key casing.
      const idx = indexKey(pin.owner, pin.repo, canonicalRef(pin.ref));
      if (!depIndex.has(idx)) depIndex.set(idx, lp);
    }
    const knownAction = new Set<string>();
    for (const p of depPins) knownAction.add(nwoLower(p.owner, p.repo));

    // Merge + dedupe remote refs (internal/pipeline/parse.go mergeActionRefs).
    const remote: ActionUse[] = [];
    const seenRef = new Set<string>();
    const malformed: string[] = [];
    const invalidSelfRef: string[] = [];
    const localPaths: string[] = [];
    for (const raw of wf.uses) {
      const c = classifyUse(raw);
      switch (c.t) {
        case "remote": {
          const use = c.use;
          const k = actionRefFullName({ owner: use.owner, repo: use.repo, path: use.path, ref: use.ref, raw: use.raw }) + "@" + use.ref;
          if (!seenRef.has(k)) {
            seenRef.add(k);
            remote.push(use);
          }
          break;
        }
        case "malformed":
          malformed.push(raw.trim());
          break;
        case "self-repository":
          if (c.badRef) invalidSelfRef.push(raw.trim());
          break;
        case "local":
          localPaths.push(raw.trim());
          break;
        default:
          break; // docker:// images and expressions are ignored per source
      }
    }

    // `$/…@ref` is invalid regardless of coverage (verify_local.go).
    if (invalidSelfRef.length > 0) {
      findings.push({
        kind: "invalid-self-repository-ref",
        severity: "error",
        workflowPath: wf.path,
        uses: invalidSelfRef[0],
        message: `self repository actions must not carry an @ref: ${invalidSelfRef.join(", ")}`,
        remediation: "drop the `@ref` suffix — `$/…` always resolves to the running ref",
      });
    }

    // localActionFindings (internal/pipeline/diagnose.go): never followed,
    // never locked — a warning for each `./…` path.
    for (const p of localPaths) {
      findings.push({
        kind: "local-action",
        severity: "warning",
        workflowPath: wf.path,
        message: `cannot follow workspace-local action ${p}`,
      });
    }

    // Divergence from Go, which aborts the workflow on malformed refs
    // (InvalidWorkflow): report each one, then keep checking.
    for (const m of malformed) {
      findings.push({
        kind: "invalid-workflow",
        severity: "error",
        workflowPath: wf.path,
        uses: m,
        message: `could not parse workflow: unparseable uses value "${m}"`,
      });
    }

    // Lookup of the use that names a recorded key, by the ref as written
    // (lockfile.RootUse); upper-case SHAs count as their lowercase form.
    const useByKey = new Map<string, ActionUse>();
    for (const use of remote) {
      const k = indexKey(use.owner, use.repo, canonicalRef(use.ref));
      if (!useByKey.has(k)) useByKey.set(k, use);
    }

    // checkUntracked (checks/structural.go): every workflow must be listed.
    if (!tracked && remote.length === 0) {
      findings.push({
        kind: "not-pinned",
        severity: "error",
        workflowPath: wf.path,
        message: "workflow has no lockfile entry",
        remediation: "run `gh actions-lock` to add it",
      });
    }

    // checkNotPinned (checks/structural.go): a use unmatched by key. A
    // bare-SHA use locked only under its tag is still missing (the backend
    // looks SHAs up by their own key); a non-SHA use whose action is pinned
    // at another ref is left to ref-changed below.
    for (const use of remote) {
      const key = indexKey(use.owner, use.repo, canonicalRef(use.ref));
      if (depIndex.has(key)) continue;
      if (!isFullSha(use.ref) && knownAction.has(nwoLower(use.owner, use.repo))) continue;
      findings.push({
        kind: "not-pinned",
        severity: "error",
        workflowPath: wf.path,
        uses: use.raw,
        pinKey: key,
        message: `used in workflow but not pinned in lockfile (${formatUseName(use.owner, use.repo, use.path)}@${use.ref})`,
        remediation: "pin with `gh actions-lock`",
      });
    }

    // checkSHARecordedRef (checks/structural.go): a workflow's own-SHA
    // entry the workflow still names by its SHA key.
    for (const lp of depPins) {
      const action = lockfile.dependencies.get(lp.key);
      if (action === undefined || !recordsOwnSha(lp.ref, action.ref)) continue;
      const use = useByKey.get(indexKey(lp.owner, lp.repo, canonicalRef(lp.ref)));
      if (use === undefined) continue;
      findings.push({
        kind: "not-pinned",
        severity: "error",
        workflowPath: wf.path,
        uses: use.raw,
        pinKey: lp.key,
        message: `lock entry for ${lp.key} records ref ${shortSha(action.ref ?? "")}, a commit SHA rather than the tag or branch it was taken from; the Actions backend rejects this pin`,
        remediation: "run `gh actions-lock` to record the tag or branch this commit came from",
      });
      blockedEntries.add(lp.key);
    }

    // checkShaAsRef (checks/structural.go): the anti-pattern warning for
    // every bare-SHA use, covered or not.
    for (const use of remote) {
      if (!isFullSha(use.ref)) continue;
      findings.push({
        kind: "sha-as-ref",
        severity: "warning",
        workflowPath: wf.path,
        uses: use.raw,
        pinKey: indexKey(use.owner, use.repo, canonicalRef(use.ref)),
        message: "pinned to a bare SHA without a symbolic ref — weakens supply-chain traceability",
        remediation: `pin to a tag instead: https://github.com/${nwoLower(use.owner, use.repo)}/releases`,
      });
    }

    // checkRefChanged (checks/structural.go): the workflow's ref disagrees
    // with every recorded pin of the same action (owner/repo).
    if (depPins.length > 0) {
      const pinsByAction = new Map<string, LockedPin[]>();
      for (const p of depPins) {
        const k = nwoLower(p.owner, p.repo);
        const list = pinsByAction.get(k) ?? [];
        list.push(p);
        pinsByAction.set(k, list);
      }
      for (const use of remote) {
        if (isFullSha(use.ref)) continue;
        const candidates = pinsByAction.get(nwoLower(use.owner, use.repo));
        if (candidates === undefined || candidates.length === 0) continue;
        if (candidates.some((p) => p.ref === use.ref)) continue;
        const p = candidates[0]!;
        findings.push({
          kind: "ref-changed",
          severity: "error",
          workflowPath: wf.path,
          uses: use.raw,
          pinKey: indexKey(p.owner, p.repo, p.ref),
          message: `workflow uses ref "${use.ref}" but lockfile pins "${p.ref}"`,
          remediation: "re-run `gh actions-lock` to refresh the lockfile, or revert the uses: line",
        });
      }
    }

    // checkStale (checks/structural.go): recorded pins no use names by key.
    for (const p of depPins) {
      if (useByKey.has(indexKey(p.owner, p.repo, canonicalRef(p.ref)))) continue;
      findings.push({
        kind: "stale",
        severity: "error",
        workflowPath: wf.path,
        pinKey: p.key,
        message: `lockfile pins ${nwoLower(p.owner, p.repo)}@${p.ref} but no uses: in this workflow references it`,
        remediation: "run `gh actions-lock` to prune the unused entry",
      });
      blockedEntries.add(p.key);
    }
  }

  // appendOwnSHAEntryFindings (cmd/gh-actions-lock/verify.go): report each
  // own-SHA entry no workflow finding already blocks on — one listed only
  // by workflows the run didn't scan, reached only through another entry's
  // `uses:`, or reached by nothing.
  for (const e of ownShaEntries(lockfile)) {
    if (blockedEntries.has(e.key)) continue;
    let where = "used by no workflow";
    let workflowPath: string | undefined;
    let remediation = "run `gh actions-lock` without workflow paths to record the tag or branch this commit came from";
    if (e.workflows.length > 0) {
      workflowPath = e.workflows[0]!;
      where = `in ${e.workflows[0]}`;
    } else if (e.parents.length > 0) {
      where = `used by ${e.parents[0]}`;
      remediation += `; if none contains it, upgrade or replace ${e.parents[0]}`;
    } else {
      remediation = "run `gh actions-lock` to drop it";
    }
    findings.push({
      kind: "not-pinned",
      severity: "error",
      workflowPath,
      pinKey: e.key,
      message: `lock entry for ${e.key}, ${where}, records ref ${shortSha(e.ref)}, a commit SHA rather than the tag or branch it was taken from; the Actions backend rejects this pin`,
      remediation,
    });
  }

  const ok = findings.every((f) => f.severity !== "error");
  return { ok, findings };
}

/**
 * Coverage verification with workspace-local composite visibility. The
 * injected reader is the same one used by resolveLockfile: remote actions
 * reachable through local composites are checked against EACH caller's own
 * workflow list. Missing local manifests and unreadable paths are errors;
 * an absent remote pin becomes the ordinary not-pinned error.
 */
export async function verifyLocalCoverageWithLocalActions(
  lockfile: Lockfile,
  workflows: readonly WorkflowUses[],
  options: LocalCompositeExpansionOptions = {},
): Promise<VerifyLocalResult> {
  const expanded = await expandLocalCompositeUses(workflows, options);
  const expansionFindings: VerifyLocalFinding[] = expanded.findings.map((finding) => ({
    kind:
      finding.kind === "invalid-self-repository-ref"
        ? "invalid-self-repository-ref"
        : finding.kind === "invalid-uses"
          ? "invalid-workflow"
          : "local-action",
    severity: finding.severity,
    workflowPath: finding.workflowPath,
    pinKey: finding.pinKey,
    message: finding.message,
    remediation: finding.remediation,
  }));
  const coverage = verifyLocalCoverage(lockfile, expanded.workflows);
  const findings = [...expansionFindings, ...coverage.findings];
  return { findings, ok: findings.every((finding) => finding.severity !== "error") };
}
