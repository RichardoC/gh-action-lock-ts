/**
 * SemVer helpers for Actions refs, ported from
 * `github/actions-lockfile` go/pkg/lockfile/version.go (MIT).
 *
 * Deliberately non-strict-semver: accepts bare versions ("2.0.0"),
 * partial versions ("v4", "v4.2"), and arbitrary suffixes that appear in
 * Actions refs but that strict semver libraries reject.
 */
/** Parsed semantic-version components of a tag. */
export interface SemVer {
    /** "v" or "" — whether the original tag had a "v" prefix. */
    readonly prefix: string;
    readonly major: number;
    readonly minor: number;
    readonly patch: number;
    /** Everything after the patch number (e.g. "-beta.1"); "" means stable. */
    readonly rest: string;
    /** Original tag string as written (e.g. "v4" or "2.0.0-rc.1"). */
    readonly raw: string;
}
/**
 * Parse a version tag into its components. Returns undefined when the tag
 * doesn't look like a version (or is a full SHA that happens to start with a
 * digit).
 */
export declare function parseSemVer(tag: string): SemVer | undefined;
/** Major-only tag string (e.g. "v4"). */
export declare function majorTag(s: SemVer): string;
/** Major.minor tag string (e.g. "v4.2"). */
export declare function minorTag(s: SemVer): string;
/** True when the version has no pre-release suffix; "v1.2.3" is stable. */
export declare function isStable(s: SemVer): boolean;
/**
 * True when the version has all three components and no pre-release suffix.
 * Only a full version uniquely identifies a release; partial tags like "v4"
 * or "v4.2" return false.
 */
export declare function isFull(s: SemVer): boolean;
/** True when the raw tag is a bare major version (e.g. "v4"). */
export declare function isMajorOnly(s: SemVer): boolean;
/** A partial tag (major-only or major.minor) — unsafe to trust without a SHA pin. */
export declare function isMutable(s: SemVer): boolean;
/**
 * True when `s` is a more specific patch version of `other`:
 * other="v4", s="v4.1.0" → true; other="v4.2", s="v4.2.1" → true.
 */
export declare function narrows(s: SemVer, other: SemVer): boolean;
/**
 * True when `s` should be preferred over `o`: higher major.minor.patch wins;
 * on a tie a stable version beats a pre-release, a v-prefixed tag beats the
 * same bare version, then lexicographic compare of the raw tag breaks the tie.
 */
export declare function semverGreater(s: SemVer, o: SemVer): boolean;
/**
 * True when `s` represents a real version upgrade over `other`.
 * Returns false for noops where `other` is already at or more specific than `s`.
 */
export declare function upgradeOver(s: SemVer, other: SemVer): boolean;
