/**
 * Online pin verification for extension-style use: for every lockfile
 * dependency, re-resolve the recorded ref on GitHub and compare the
 * resulting commit with the recorded digest, and re-check the repository's
 * numeric identity.
 *
 * This is a deliberately simplified check relative to `gh actions-lock`'s
 * full runner-parity pass (internal/pipeline/parity.go, which peels tag
 * objects, walks the Compare API for ancestry, and reverse-looks-up moved
 * tags via internal/resolve/pick.go's tag/branch picking). Full parity —
 * ref-moved/unreachable-pin discrimination, tag-commit-mismatch on exact
 * release tags, repo rename detection by canonical name — is future M2
 * work; the finding vocabulary below is chosen so those categories can be
 * added without re-shaping the result.
 *
 * Divergence: the check ignores a per-entry `hostname` field and verifies
 * every entry through the single injected client; a lockfile that pins
 * more than one GitHub instance must be split per client by the caller.
 *
 * Ports, in part:
 *   - moved-ref: checks.MisleadingSHA checkRefMovedAndForgery + MarkRefMoved
 *     (internal/pipeline/checks/misleading.go) — the observed-commit
 *     mismatch; the ancestry upgrade to unreachable-pin (Compare API,
 *     ghapi.CompareCommits) is the M2 part.
 *   - commit-mismatch: comparisons are EqualFold over hex digests
 *     (lockedPin.SHA / MarkRefMoved), the same rule parity applies to
 *     fully-qualified SHA keys.
 *   - transfer: parity.go's idChanged → RepoReplaced (repo ID differs:
 *     error) and the same-repo-ID rename/transfer class of RepoRenamed
 *     (warning; parity detects it by full_name, our client surface only
 *     carries numeric identity, so a recorded owner_id that now differs
 *     flags it).
 *   - unresolvable: diagnose.go missingRefs/resolveErrFinding — a ref
 *     missing while the repo is still readable is reported differently
 *     from the repo itself being gone, and a transport GitHub never
 *     answered is marked retryable (checks.ReachabilityUnknown).
 */
import type { Lockfile } from "../lockfile.ts";
import type { GitHubClient } from "./client.ts";
/** Machine-readable finding kinds. */
export type VerifyPinsFindingKind = 
/** The recorded tag/branch now resolves to a different commit (Go: ref-moved, warning). */
"moved-ref"
/** A fully-qualified SHA key that resolves to a different commit than the recorded digest (error). */
 | "commit-mismatch"
/** The repository's numeric identity changed vs. the record (Go: repo-replaced / repo-renamed). */
 | "transfer"
/** The ref or repository could not be resolved at all (Go: ref-missing / repo-unavailable). */
 | "unresolvable";
export type VerifyPinsSeverity = "error" | "warning";
/** One per-dependency verification finding. */
export interface VerifyPinsFinding {
    readonly kind: VerifyPinsFindingKind;
    readonly severity: VerifyPinsSeverity;
    /** The dependency entry's canonical pin key. */
    readonly pinKey: string;
    /** What the lockfile records (commit digest or ref), as relevant to the finding. */
    readonly expected?: string;
    /** What GitHub currently answers (observed commit or identity component). */
    readonly actual?: string;
    /** True when GitHub didn't answer (outage or rate limit) and a retry may clear the finding. */
    readonly retryable?: boolean;
    /** Human-facing description; the Go analog is named in the kind docs. */
    readonly message: string;
    readonly remediation?: string;
}
export interface VerifyPinsResult {
    /** True when no finding carries severity "error". */
    readonly ok: boolean;
    /**
     * Findings in the lockfile's dependency order (deterministic regardless
     * of request completion order), each entry contributing at most one
     * finding per failed check in the order unresolvable → transfer →
     * commit-mismatch / moved-ref.
     */
    readonly findings: readonly VerifyPinsFinding[];
}
export interface VerifyPinsOptions {
    /** Bounded concurrency; default 5, minimum 1. */
    readonly concurrency?: number;
}
/**
 * Verify every lockfile dependency against GitHub through the injected
 * client. Returns a promise resolving once all dependencies are checked
 * (the result is fully determined, so no streaming variant is offered).
 *
 * Per dependency (misleading.go + parity.go, scoped as documented above):
 *  1. A symbolic recorded ref is re-resolved; a commit mismatch is a
 *     "moved-ref" warning (Go: ref-moved). An exact-tag mismatch Go
 *     further classifies as tag-commit-mismatch error; that split is M2.
 *  2. A full-SHA key ref is confirmed to exist and to match the recorded
 *     digest; a different commit is a "commit-mismatch" error.
 *  3. owner_id/repo_id are compared against /repos/{owner}/{repo}; a
 *     changed repo_id is a "transfer" error (Go: repo-replaced), a changed
 *     owner_id with the repo_id intact is a "transfer" warning (the
 *     runner follows the transfer redirect).
 *  4. Failures are "unresolvable": a ref missing inside a readable repo
 *     vs. the repo gone are distinguished where possible; transport
 *     errors carry `retryable: true`.
 */
export declare function verifyPins(lockfile: Lockfile, client: GitHubClient, opts?: VerifyPinsOptions): Promise<VerifyPinsResult>;
