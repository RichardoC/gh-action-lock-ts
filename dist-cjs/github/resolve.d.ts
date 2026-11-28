/**
 * The M2 lockfile generator: resolve every `uses:` in the given workflows
 * into a lockfile matching `gh actions-lock`'s dependency DAG
 * (direct pins per workflow, transitive closure in per-entry `uses:` lists).
 *
 * Ported from `github/gh-actions-lock` (MIT), primarily:
 *   - internal/resolve/discovery.go — ResolveAllRecursive: the BFS waves,
 *     the path-aware `seen{}` dedup (ghapi.ForActionRef: owner/repo
 *     lowercased, sub-action path and ref preserved; full SHAs lowered on
 *     intake, as internal/pipeline/parse.go lowercaseSHAs does), the depth
 *     cap, CompositeUses, and the missing-action.yml-is-a-leaf rule
 *     (`if yml == "" { continue }`).
 *   - internal/uses/uses.go — Classify: which `uses:` values lock (remote
 *     repository actions); which never reach a lockfile (`./…` local
 *     paths, `docker://` images, `${{ }}` expressions, bare `$/…`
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
 *     dropped, sorted, deduped); each workflow's list holds ONLY the refs
 *     that appear in the workflow file itself. Maintainer note: the upstream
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
import { type SerializableLockfile } from "../serialize.ts";
import { type GitHubClient } from "./client.ts";
/** What resolveLockfile does when the composite recursion cap trips. */
export type MaxDepthPolicy = "error" | "finding";
/** gh-actions-lock resolver.go DefaultMaxRecursionDepth (10): the runner's composite recursion limit. */
export declare const DEFAULT_MAX_RECURSION_DEPTH = 10;
/** Bounded parallel resolver calls (same default width as verify-pins.ts). */
export declare const DEFAULT_RESOLVE_CONCURRENCY = 5;
/** process.emitWarning code used when the composite recursion cap trips. */
export declare const MAX_DEPTH_EXCEEDED_WARNING_CODE = "GH_ACTION_LOCK_MAX_DEPTH_EXCEEDED";
/** process.emitWarning type (warning name) used when the cap trips. */
export declare const MAX_DEPTH_EXCEEDED_WARNING_TYPE = "GHActionLock";
/** Machine-readable finding kinds (open string union: new kinds may appear). */
export type ResolveLockfileFindingKind = 
/** The named ref does not exist / resolves to no commit (RefNotFoundError wording). */
"ref-unresolvable"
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
/**
 * Generate a lockfile from the workflows' raw `uses:` strings: BFS from
 * each workflow's remote uses through composite action manifests, emitting
 * the per-entry DAG exactly as `gh actions-lock` writes it.
 *
 * Deterministic regardless of transport timing: every wave's results are
 * re-ordered to the wave's queue order before children are enqueued, and
 * findings are sorted by (workflowPath, pinKey, kind) at the end.
 */
export declare function resolveLockfile(workflows: readonly WorkflowUses[], resolver: LockfileResolver, opts?: ResolveLockfileOptions): Promise<ResolveLockfileResult>;
