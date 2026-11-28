/**
 * Ref classification and digest helpers, ported from
 * `github/actions-lockfile` go/pkg/lockfile/ref.go (MIT).
 */
import { isStable, parseSemVer } from "./semver.js";
/**
 * Classify a lockfile ref value into its tag/branch constituents. A ref that
 * parses as a stable semver is returned as `tag`; otherwise as `branch`.
 * An empty ref yields both empty.
 */
export function splitRef(ref) {
    if (ref === "")
        return { tag: "", branch: "" };
    const sv = parseSemVer(ref);
    if (sv !== undefined && isStable(sv))
        return { tag: ref, branch: "" };
    return { tag: "", branch: ref };
}
/**
 * Pick the single ref value for lockfile serialization.
 * Tag wins if non-empty, else branch. Both empty yields empty.
 */
export function bestRef(tag, branch) {
    return tag !== "" ? tag : branch;
}
export function digestLength(algo) {
    switch (algo) {
        case "sha1":
            return 160 / 4; // 40 hex chars
        case "sha256":
            return 256 / 4; // 64 hex chars
        default:
            return undefined;
    }
}
export function isValidDigest(algo, digest) {
    const expected = digestLength(algo);
    if (expected === undefined || digest.length !== expected)
        return false;
    return /^[0-9a-f]+$/.test(digest);
}
/**
 * True when `s` is a well-formed algo-hex digest
 * (e.g. "sha1-abc123...", "sha256-abc123...").
 */
export function isValidAlgoHex(s) {
    const dashIdx = s.indexOf("-");
    if (dashIdx <= 0 || dashIdx === s.length - 1)
        return false;
    const algo = s.slice(0, dashIdx).toLowerCase();
    const hex = s.slice(dashIdx + 1).toLowerCase();
    return isValidDigest(algo, hex);
}
