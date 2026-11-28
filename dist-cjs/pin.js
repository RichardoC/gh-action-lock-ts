"use strict";
/**
 * Pin keys, ported from `github/actions-lockfile` go/pkg/lockfile/pin.go (MIT).
 *
 * Pins identify an action at repo+ref granularity, matching the runner, which
 * downloads owner/repo@ref once and reuses the tree for any sub-action path.
 * Sub-action paths (e.g. the save in actions/cache/save@v4) are not part of
 * the serialized pin-key form.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.canonicalPin = canonicalPin;
exports.pinString = pinString;
exports.indexKey = indexKey;
exports.parsePin = parsePin;
exports.isFullSha = isFullSha;
exports.shortSha = shortSha;
exports.isValidRef = isValidRef;
exports.parsePinV001 = parsePinV001;
const nwo_ts_1 = require("./nwo.js");
/** Copy of `p` with owner and repo lowercased. */
function canonicalPin(p) {
    const owner = p.owner.toLowerCase();
    const repo = p.repo.toLowerCase();
    return { nwo: `${owner}/${repo}`, owner, repo, ref: p.ref };
}
/**
 * Canonical pin form "OWNER/REPO@REF".
 * This doubles as the actions-map key in the lockfile.
 */
function pinString(p) {
    const c = canonicalPin(p);
    return `${c.nwo}@${c.ref}`;
}
/** Normalized lookup key for a dependency entry: "OWNER/REPO@REF". */
function indexKey(owner, repo, ref) {
    return pinString({ nwo: `${owner}/${repo}`, owner, repo, ref });
}
/**
 * Parse a canonical pin string "OWNER/REPO@REF". Returns undefined when the
 * "@" separator is missing or the repo portion carries a sub-action path
 * (e.g. "owner/repo/sub@ref"), which the repo-scoped grammar rejects.
 * On success owner and repo are lowercased; ref preserves source casing.
 */
function parsePin(s) {
    const atIdx = s.indexOf("@");
    if (atIdx <= 0 || atIdx === s.length - 1)
        return undefined;
    const repoPath = s.slice(0, atIdx);
    const ref = s.slice(atIdx + 1);
    // Repo-scoped grammar: reject sub-action paths in the repo portion.
    if (countSlashes(repoPath) !== 1)
        return undefined;
    const nwo = (0, nwo_ts_1.splitNwo)(repoPath);
    if (nwo === undefined)
        return undefined;
    if (!isValidRef(ref))
        return undefined;
    return canonicalPin({ nwo: `${nwo.owner}/${nwo.repo}`, owner: nwo.owner, repo: nwo.repo, ref });
}
function countSlashes(s) {
    let n = 0;
    for (let i = 0; i < s.length; i++)
        if (s.charCodeAt(i) === 0x2f)
            n++;
    return n;
}
/**
 * True when `s` looks like a full commit hash (SHA-1 or SHA-256).
 * Callers use this to distinguish bare-SHA `uses:` refs from symbolic refs.
 */
function isFullSha(s) {
    if (s.length !== 40 && s.length !== 64)
        return false;
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        const isDigit = c >= 0x30 && c <= 0x39;
        const isLowerHex = c >= 0x61 && c <= 0x66;
        const isUpperHex = c >= 0x41 && c <= 0x46;
        if (!(isDigit || isLowerHex || isUpperHex))
            return false;
    }
    return true;
}
/** First 12 characters of a SHA, or the full string if shorter. */
function shortSha(s) {
    return s.length <= 12 ? s : s.slice(0, 12);
}
/**
 * True when `s` matches the bare "algo-hexdigest" pattern (e.g.
 * "sha1-abc..."). Ported from compat.go's looksLikeAlgoHex; unlike
 * {@link isValidAlgoHex} this accepts already-lowercase hex only, so stray
 * mixed-case candidates such as "refs/heads/main" don't accidentally strip.
 */
function looksLikeAlgoHex(s) {
    const dashIdx = s.indexOf("-");
    if (dashIdx <= 0 || dashIdx === s.length - 1)
        return false;
    const algo = s.slice(0, dashIdx);
    if (algo !== "sha1" && algo !== "sha256")
        return false;
    const hex = s.slice(dashIdx + 1);
    if (hex.length === 0)
        return false;
    return /^[0-9a-f]+$/.test(hex);
}
/** The ref (the part after @) must be non-empty and without colons. */
function isValidRef(ref) {
    if (ref === "")
        return false;
    return !ref.includes(":");
}
/**
 * Parse a v0.0.1 pin key: "OWNER/REPO@REF:ALGO-HEX" or the simpler
 * "OWNER/REPO@REF" form (some v0.0.1 lockfiles used tags without the digest
 * suffix). Ported from compat.go's parsePinV001.
 */
function parsePinV001(s) {
    const atIdx = s.indexOf("@");
    if (atIdx <= 0 || atIdx === s.length - 1)
        return undefined;
    const repoPath = s.slice(0, atIdx);
    const refAndMaybeSuffix = s.slice(atIdx + 1);
    if (countSlashes(repoPath) !== 1)
        return undefined;
    const nwo = (0, nwo_ts_1.splitNwo)(repoPath);
    if (nwo === undefined)
        return undefined;
    // Strip the optional :algo-hex suffix.
    let ref = refAndMaybeSuffix;
    const colonIdx = refAndMaybeSuffix.lastIndexOf(":");
    if (colonIdx > 0) {
        const possibleDigest = refAndMaybeSuffix.slice(colonIdx + 1);
        const possibleRef = refAndMaybeSuffix.slice(0, colonIdx);
        if (looksLikeAlgoHex(possibleDigest))
            ref = possibleRef;
    }
    if (!isValidRef(ref))
        return undefined;
    return canonicalPin({ nwo: `${nwo.owner}/${nwo.repo}`, owner: nwo.owner, repo: nwo.repo, ref });
}
//# sourceMappingURL=pin.js.map