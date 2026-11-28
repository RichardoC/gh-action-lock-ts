/**
 * Lockfile reading: parsing, validation, canonicalization, and compatibility,
 * ported from `github/actions-lockfile` go/pkg/lockfile/{lockfile,compat}.go (MIT).
 *
 * Bytes in, value out: no fs/network. The caller owns I/O.
 *
 * - Structural validity: unknown top-level keys are rejected; version-scoped
 *   required action fields must be present.
 * - Does NOT verify pin integrity or that actions exist on GitHub.
 * - Accepts schema v0.0.1–v0.0.3 and normalizes the in-memory form to
 *   v0.0.3 (the version on the returned file is always LOCKFILE_VERSION).
 * - Dependency keys and workflow entries are canonicalized (lowercased
 *   owner/repo) so lookups by pin text are casing-agnostic. Workflow path
 *   keys are not canonicalized — file paths are case-sensitive.
 */
/** Latest lockfile schema version this library writes/normalizes to. */
export declare const LOCKFILE_VERSION = "v0.0.3";
/** All schema versions the reader accepts, oldest → newest. */
export declare const SUPPORTED_LOCKFILE_VERSIONS: readonly ["v0.0.1", "v0.0.2", "v0.0.3"];
/** Canonical repo-relative location of the dependency lockfile. */
export declare const LOCKFILE_PATH = ".github/workflows/actions.lock";
/** Canonical name of the CLI extension that manages lockfiles. */
export declare const CLI_NAME = "gh actions-lock";
/** Maximum input size parse() accepts (DoS guard). 1 MiB. */
export declare const MAX_PARSE_SIZE: number;
/**
 * Per-action metadata recorded under a canonical pin key.
 */
export interface Action {
    /**
     * GitHub instance that owns the dependency. Empty means the home host:
     * the tenant on a GHE.com data-residency instance, or github.com on
     * github.com. Producers set it only to github.com, for github.com-bound
     * pins on a GHE.com data-residency instance.
     */
    hostname?: string;
    /** Git ref the commit was resolved from (required in v0.0.2+). */
    ref?: string;
    /** Digest in algo-prefixed form, e.g. "sha1-abc123..." (required). */
    commit?: string;
    /** Host-specific numeric IDs; used to detect repo/owner transfers. */
    owner_id?: number;
    repo_id?: number;
    /** Direct nested dependencies as canonical pin keys (composite actions). */
    uses?: string[];
}
/**
 * Controls which lockfile schema versions a consumer accepts.
 * Servers set their own policy to control the rollout of new formats.
 */
export interface VersionPolicy {
    /** Oldest version the consumer can read. */
    readonly min: string;
    /** Newest version the consumer can read. */
    readonly max: string;
}
/** Policy accepting all versions this library can parse, oldest → latest. */
export declare function defaultPolicy(): VersionPolicy;
/**
 * The parsed lockfile. `dependencies` maps each canonical pin key
 * (OWNER/REPO@REF) to resolved metadata, deduplicated across workflows.
 * `workflows` maps each repo-relative workflow path to its flat transitive
 * list of canonical pin keys.
 */
export interface Lockfile {
    /** Always LOCKFILE_VERSION after a successful parse. */
    readonly version: string;
    dependencies: Map<string, Action>;
    workflows: Map<string, string[]>;
}
/** Lockfile plus the retained YAML tree for 1-indexed position diagnostics. */
export interface ParsedLockfile extends Lockfile {
    /**
     * 1-indexed line/column of the value reached by following `path` as a
     * sequence of mapping keys from the lockfile root
     * (e.g. position("version") points at the version value). Zeroes when the
     * path cannot be resolved.
     */
    position(...path: string[]): {
        line: number;
        column: number;
    };
    /** Like position(), but resolves the final segment's *key* node. */
    keyPosition(...path: string[]): {
        line: number;
        column: number;
    };
}
/**
 * Parse the contents of a lockfile. Pass the text of
 * `.github/workflows/actions.lock` (the LOCKFILE_PATH constant).
 *
 * Checks structural validity — unknown top-level keys are rejected and
 * required action fields must be present — but does not verify pin integrity
 * or that actions exist on GitHub.
 *
 * The optional `paths` scope limits required-field validation to the
 * entries those workflows reference (everything is still parsed and
 * returned). Omit it to validate every entry — the right choice for
 * whole-file tooling.
 */
export declare function parse(contents: string, ...paths: string[]): ParsedLockfile;
/** Like parse(), but enforces version bounds [policy.min, policy.max] inclusive. */
export declare function parseWithPolicy(contents: string, policy: VersionPolicy, ...paths: string[]): ParsedLockfile;
