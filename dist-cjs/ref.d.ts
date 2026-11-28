/**
 * Ref classification and digest helpers, ported from
 * `github/actions-lockfile` go/pkg/lockfile/ref.go (MIT).
 */
/**
 * Classify a lockfile ref value into its tag/branch constituents. A ref that
 * parses as a stable semver is returned as `tag`; otherwise as `branch`.
 * An empty ref yields both empty.
 */
export declare function splitRef(ref: string): {
    tag: string;
    branch: string;
};
/**
 * Pick the single ref value for lockfile serialization.
 * Tag wins if non-empty, else branch. Both empty yields empty.
 */
export declare function bestRef(tag: string, branch: string): string;
export declare function digestLength(algo: string): number | undefined;
export declare function isValidDigest(algo: string, digest: string): boolean;
/**
 * True when `s` is a well-formed algo-hex digest
 * (e.g. "sha1-abc123...", "sha256-abc123...").
 */
export declare function isValidAlgoHex(s: string): boolean;
