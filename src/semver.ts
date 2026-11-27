/**
 * SemVer helpers for Actions refs, ported from
 * `github/actions-lockfile` go/pkg/lockfile/version.go (MIT).
 *
 * Deliberately non-strict-semver: accepts bare versions ("2.0.0"),
 * partial versions ("v4", "v4.2"), and arbitrary suffixes that appear in
 * Actions refs but that strict semver libraries reject.
 */

import { isFullSha } from "./pin.ts";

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

const versionRe = /^(v?)(\d+)(?:\.(\d+))?(?:\.(\d+))?([\s\S]*)$/;

/**
 * Parse a version tag into its components. Returns undefined when the tag
 * doesn't look like a version (or is a full SHA that happens to start with a
 * digit).
 */
export function parseSemVer(tag: string): SemVer | undefined {
  if (isFullSha(tag)) return undefined;
  const m = versionRe.exec(tag);
  if (!m) return undefined;
  const major = Number(m[2]);
  if (!Number.isSafeInteger(major)) return undefined;
  const minor = m[3] === undefined ? 0 : Number(m[3]);
  const patch = m[4] === undefined ? 0 : Number(m[4]);
  if (m[3] !== undefined && !Number.isSafeInteger(minor)) return undefined;
  if (m[4] !== undefined && !Number.isSafeInteger(patch)) return undefined;
  return { prefix: m[1] ?? "", major, minor, patch, rest: m[5] ?? "", raw: tag };
}

/** Major-only tag string (e.g. "v4"). */
export function majorTag(s: SemVer): string {
  return `${s.prefix}${s.major}`;
}

/** Major.minor tag string (e.g. "v4.2"). */
export function minorTag(s: SemVer): string {
  return `${s.prefix}${s.major}.${s.minor}`;
}

/** True when the version has no pre-release suffix; "v1.2.3" is stable. */
export function isStable(s: SemVer): boolean {
  return s.rest === "";
}

/**
 * True when the version has all three components and no pre-release suffix.
 * Only a full version uniquely identifies a release; partial tags like "v4"
 * or "v4.2" return false.
 */
export function isFull(s: SemVer): boolean {
  return s.rest === "" && s.raw !== majorTag(s) && s.raw !== minorTag(s);
}

/** True when the raw tag is a bare major version (e.g. "v4"). */
export function isMajorOnly(s: SemVer): boolean {
  return s.raw === majorTag(s);
}

/** A partial tag (major-only or major.minor) — unsafe to trust without a SHA pin. */
export function isMutable(s: SemVer): boolean {
  return !isFull(s);
}

/**
 * True when `s` is a more specific patch version of `other`:
 * other="v4", s="v4.1.0" → true; other="v4.2", s="v4.2.1" → true.
 */
export function narrows(s: SemVer, other: SemVer): boolean {
  if (!isFull(s) || s.major !== other.major) return false;
  if (!isMajorOnly(other) && other.minor !== s.minor) return false;
  return true;
}

/**
 * True when `s` should be preferred over `o`: higher major.minor.patch wins;
 * on a tie a stable version beats a pre-release, a v-prefixed tag beats the
 * same bare version, then lexicographic compare of the raw tag breaks the tie.
 */
export function semverGreater(s: SemVer, o: SemVer): boolean {
  const sv = [s.major, s.minor, s.patch];
  const ov = [o.major, o.minor, o.patch];
  for (let i = 0; i < 3; i++) {
    if (sv[i] !== ov[i]) return sv[i]! > ov[i]!;
  }
  if (isStable(s) !== isStable(o)) return isStable(s);
  if (s.prefix === "v" ? o.prefix !== "v" : o.prefix === "v") {
    return s.prefix === "v";
  }
  return s.raw > o.raw;
}

/**
 * True when `s` represents a real version upgrade over `other`.
 * Returns false for noops where `other` is already at or more specific than `s`.
 */
export function upgradeOver(s: SemVer, other: SemVer): boolean {
  if (s.rest !== "") return false;
  if (s.major < other.major) return false;
  if (s.major === other.major) {
    if (isMajorOnly(s)) return false;
    if (s.minor < other.minor) return false;
    if (s.minor === other.minor && s.patch <= other.patch) return false;
  }
  return true;
}
