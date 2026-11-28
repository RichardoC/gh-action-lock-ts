/**
 * Pin keys, ported from `github/actions-lockfile` go/pkg/lockfile/pin.go (MIT).
 *
 * Pins identify an action at repo+ref granularity, matching the runner, which
 * downloads owner/repo@ref once and reuses the tree for any sub-action path.
 * Sub-action paths (e.g. the save in actions/cache/save@v4) are not part of
 * the serialized pin-key form.
 */
/** Parsed components of a dependency pin key "OWNER/REPO@REF". */
export interface Pin {
    /** "actions/checkout" */
    readonly nwo: string;
    readonly owner: string;
    readonly repo: string;
    /** Ref preserves source casing — git refs are case-sensitive. */
    readonly ref: string;
}
/** Copy of `p` with owner and repo lowercased. */
export declare function canonicalPin(p: Pin): Pin;
/**
 * Canonical pin form "OWNER/REPO@REF".
 * This doubles as the actions-map key in the lockfile.
 */
export declare function pinString(p: Pin): string;
/** Normalized lookup key for a dependency entry: "OWNER/REPO@REF". */
export declare function indexKey(owner: string, repo: string, ref: string): string;
/**
 * Parse a canonical pin string "OWNER/REPO@REF". Returns undefined when the
 * "@" separator is missing or the repo portion carries a sub-action path
 * (e.g. "owner/repo/sub@ref"), which the repo-scoped grammar rejects.
 * On success owner and repo are lowercased; ref preserves source casing.
 */
export declare function parsePin(s: string): Pin | undefined;
/**
 * True when `s` looks like a full commit hash (SHA-1 or SHA-256).
 * Callers use this to distinguish bare-SHA `uses:` refs from symbolic refs.
 */
export declare function isFullSha(s: string): boolean;
/** First 12 characters of a SHA, or the full string if shorter. */
export declare function shortSha(s: string): string;
/** The ref (the part after @) must be non-empty and without colons. */
export declare function isValidRef(ref: string): boolean;
/**
 * Parse a v0.0.1 pin key: "OWNER/REPO@REF:ALGO-HEX" or the simpler
 * "OWNER/REPO@REF" form (some v0.0.1 lockfiles used tags without the digest
 * suffix). Ported from compat.go's parsePinV001.
 */
export declare function parsePinV001(s: string): Pin | undefined;
