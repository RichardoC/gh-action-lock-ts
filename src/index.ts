/**
 * gh-action-lock-ts — GitHub Actions workflow dependency lockfile library.
 *
 * Parses, validates, and deterministically serializes
 * `.github/workflows/actions.lock` per the authoritative schema in
 * github/actions-lockfile (v0.0.1–v0.0.3; this library writes v0.0.3).
 *
 * Core rules (see AGENTS.md):
 * - pure functions on strings/structs; no fs/net imports here
 * - consumer injects the GitHub API transport
 * - output is byte-deterministic
 */

/** Latest lockfile schema version this library writes. */
export const LOCKFILE_VERSION = "v0.0.3" as const;

/** All schema versions the reader accepts (normalized to v0.0.3 in memory). */
export const SUPPORTED_LOCKFILE_VERSIONS = [
  "v0.0.1",
  "v0.0.2",
  "v0.0.3",
] as const;

/** Canonical lockfile path, relative to the repository root. */
export const LOCKFILE_PATH = ".github/workflows/actions.lock" as const;
