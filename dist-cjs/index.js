/**
 * gh-action-lock-ts — GitHub Actions workflow dependency lockfile library.
 *
 * Parses, validates, and deterministically serializes
 * `.github/workflows/actions.lock` per the authoritative format defined by
 * `github/actions-lockfile` (schema v0.0.1–v0.0.3; this library writes
 * and normalizes to v0.0.3).
 *
 * Core rules (see AGENTS.md):
 * - pure functions on strings + typed structs; no fs/net imports here
 * - the consumer injects the GitHub API transport
 * - serialized output is byte-deterministic
 */
export { CLI_NAME, LOCKFILE_PATH, LOCKFILE_VERSION, MAX_PARSE_SIZE, SUPPORTED_LOCKFILE_VERSIONS, defaultPolicy, parse, parseWithPolicy, } from "./lockfile.js";
export { LockfileParseError, LockfileSerializeError, isLockfileError, isLockfileParseError, isLockfileSerializeError, } from "./errors.js";
export { MAX_ACTION_META_SIZE, parseActionMeta } from "./action-meta.js";
export { canonicalPin, indexKey, isFullSha, isValidRef, parsePin, parsePinV001, pinString, shortSha, } from "./pin.js";
export { actionRefFullName, actionRefNwo, isLocalReusableWorkflow, parseActionRef, parseReusableWorkflowRef, reusableWorkflowFullName, reusableWorkflowNwo, } from "./uses.js";
export { splitNwo } from "./nwo.js";
export { isFull, isMajorOnly, isMutable, isStable, majorTag, minorTag, narrows, parseSemVer, semverGreater, upgradeOver, } from "./semver.js";
export { bestRef, isValidAlgoHex, splitRef } from "./ref.js";
export { LOCKFILE_HEADER, canonicalRef, serialize, } from "./serialize.js";
export { verifyLocalCoverage, } from "./verify-local.js";
export { FetchGitHubClient, DEFAULT_GITHUB_API_BASE_URL, GitHubClientError, } from "./github/client.js";
export { DEFAULT_MAX_RECURSION_DEPTH, DEFAULT_RESOLVE_CONCURRENCY, MAX_DEPTH_EXCEEDED_WARNING_CODE, MAX_DEPTH_EXCEEDED_WARNING_TYPE, resolveLockfile, } from "./github/resolve.js";
export { verifyPins, } from "./github/verify-pins.js";
