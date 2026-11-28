"use strict";
/**
 * Ref classification and digest helpers, ported from
 * `github/actions-lockfile` go/pkg/lockfile/ref.go (MIT).
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.splitRef = splitRef;
exports.bestRef = bestRef;
exports.digestLength = digestLength;
exports.isValidDigest = isValidDigest;
exports.isValidAlgoHex = isValidAlgoHex;
const semver_ts_1 = require("./semver.js");
/**
 * Classify a lockfile ref value into its tag/branch constituents. A ref that
 * parses as a stable semver is returned as `tag`; otherwise as `branch`.
 * An empty ref yields both empty.
 */
function splitRef(ref) {
    if (ref === "")
        return { tag: "", branch: "" };
    const sv = (0, semver_ts_1.parseSemVer)(ref);
    if (sv !== undefined && (0, semver_ts_1.isStable)(sv))
        return { tag: ref, branch: "" };
    return { tag: "", branch: ref };
}
/**
 * Pick the single ref value for lockfile serialization.
 * Tag wins if non-empty, else branch. Both empty yields empty.
 */
function bestRef(tag, branch) {
    return tag !== "" ? tag : branch;
}
function digestLength(algo) {
    switch (algo) {
        case "sha1":
            return 160 / 4; // 40 hex chars
        case "sha256":
            return 256 / 4; // 64 hex chars
        default:
            return undefined;
    }
}
function isValidDigest(algo, digest) {
    const expected = digestLength(algo);
    if (expected === undefined || digest.length !== expected)
        return false;
    return /^[0-9a-f]+$/.test(digest);
}
/**
 * True when `s` is a well-formed algo-hex digest
 * (e.g. "sha1-abc123...", "sha256-abc123...").
 */
function isValidAlgoHex(s) {
    const dashIdx = s.indexOf("-");
    if (dashIdx <= 0 || dashIdx === s.length - 1)
        return false;
    const algo = s.slice(0, dashIdx).toLowerCase();
    const hex = s.slice(dashIdx + 1).toLowerCase();
    return isValidDigest(algo, hex);
}
//# sourceMappingURL=ref.js.map