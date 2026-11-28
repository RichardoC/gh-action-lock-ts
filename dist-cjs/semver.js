"use strict";
/**
 * SemVer helpers for Actions refs, ported from
 * `github/actions-lockfile` go/pkg/lockfile/version.go (MIT).
 *
 * Deliberately non-strict-semver: accepts bare versions ("2.0.0"),
 * partial versions ("v4", "v4.2"), and arbitrary suffixes that appear in
 * Actions refs but that strict semver libraries reject.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.parseSemVer = parseSemVer;
exports.majorTag = majorTag;
exports.minorTag = minorTag;
exports.isStable = isStable;
exports.isFull = isFull;
exports.isMajorOnly = isMajorOnly;
exports.isMutable = isMutable;
exports.narrows = narrows;
exports.semverGreater = semverGreater;
exports.upgradeOver = upgradeOver;
const pin_ts_1 = require("./pin.js");
const versionRe = /^(v?)(\d+)(?:\.(\d+))?(?:\.(\d+))?([\s\S]*)$/;
/**
 * Parse a version tag into its components. Returns undefined when the tag
 * doesn't look like a version (or is a full SHA that happens to start with a
 * digit).
 */
function parseSemVer(tag) {
    if ((0, pin_ts_1.isFullSha)(tag))
        return undefined;
    const m = versionRe.exec(tag);
    if (!m)
        return undefined;
    const major = Number(m[2]);
    if (!Number.isSafeInteger(major))
        return undefined;
    const minor = m[3] === undefined ? 0 : Number(m[3]);
    const patch = m[4] === undefined ? 0 : Number(m[4]);
    if (m[3] !== undefined && !Number.isSafeInteger(minor))
        return undefined;
    if (m[4] !== undefined && !Number.isSafeInteger(patch))
        return undefined;
    return { prefix: m[1] ?? "", major, minor, patch, rest: m[5] ?? "", raw: tag };
}
/** Major-only tag string (e.g. "v4"). */
function majorTag(s) {
    return `${s.prefix}${s.major}`;
}
/** Major.minor tag string (e.g. "v4.2"). */
function minorTag(s) {
    return `${s.prefix}${s.major}.${s.minor}`;
}
/** True when the version has no pre-release suffix; "v1.2.3" is stable. */
function isStable(s) {
    return s.rest === "";
}
/**
 * True when the version has all three components and no pre-release suffix.
 * Only a full version uniquely identifies a release; partial tags like "v4"
 * or "v4.2" return false.
 */
function isFull(s) {
    return s.rest === "" && s.raw !== majorTag(s) && s.raw !== minorTag(s);
}
/** True when the raw tag is a bare major version (e.g. "v4"). */
function isMajorOnly(s) {
    return s.raw === majorTag(s);
}
/** A partial tag (major-only or major.minor) — unsafe to trust without a SHA pin. */
function isMutable(s) {
    return !isFull(s);
}
/**
 * True when `s` is a more specific patch version of `other`:
 * other="v4", s="v4.1.0" → true; other="v4.2", s="v4.2.1" → true.
 */
function narrows(s, other) {
    if (!isFull(s) || s.major !== other.major)
        return false;
    if (!isMajorOnly(other) && other.minor !== s.minor)
        return false;
    return true;
}
/**
 * True when `s` should be preferred over `o`: higher major.minor.patch wins;
 * on a tie a stable version beats a pre-release, a v-prefixed tag beats the
 * same bare version, then lexicographic compare of the raw tag breaks the tie.
 */
function semverGreater(s, o) {
    const sv = [s.major, s.minor, s.patch];
    const ov = [o.major, o.minor, o.patch];
    for (let i = 0; i < 3; i++) {
        if (sv[i] !== ov[i])
            return sv[i] > ov[i];
    }
    if (isStable(s) !== isStable(o))
        return isStable(s);
    if (s.prefix === "v" ? o.prefix !== "v" : o.prefix === "v") {
        return s.prefix === "v";
    }
    return s.raw > o.raw;
}
/**
 * True when `s` represents a real version upgrade over `other`.
 * Returns false for noops where `other` is already at or more specific than `s`.
 */
function upgradeOver(s, other) {
    if (s.rest !== "")
        return false;
    if (s.major < other.major)
        return false;
    if (s.major === other.major) {
        if (isMajorOnly(s))
            return false;
        if (s.minor < other.minor)
            return false;
        if (s.minor === other.minor && s.patch <= other.patch)
            return false;
    }
    return true;
}
//# sourceMappingURL=semver.js.map