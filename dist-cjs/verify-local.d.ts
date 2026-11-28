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
/** Machine-readable finding kinds, mirroring checks.Category values. */
export type VerifyLocalFindingKind = 
/** No lockfile entry for a workflow or a `uses:` ref (checks.NotPinned). */
"not-pinned"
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
/**
 * Run the offline coverage check: every remote `uses:` ref in every
 * workflow must have a matching lockfile entry, keyed exactly as the use
 * names it. Ported from pipeline.VerifyLocalCoverage (verify_local.go),
 * which calls checks.RunChecks with a nil resolver plus the local-action
 * and self-repository handling, and cmd-level appendOwnSHAEntryFindings.
 */
export declare function verifyLocalCoverage(lockfile: Lockfile, workflows: readonly WorkflowUses[]): VerifyLocalResult;
