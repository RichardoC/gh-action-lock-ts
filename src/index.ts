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

export {
  CLI_NAME,
  LOCKFILE_PATH,
  LOCKFILE_VERSION,
  MAX_PARSE_SIZE,
  SUPPORTED_LOCKFILE_VERSIONS,
  defaultPolicy,
  parse,
  parseWithPolicy,
  type Action,
  type Lockfile,
  type ParsedLockfile,
  type VersionPolicy,
} from "./lockfile.ts";

export {
  LockfileParseError,
  LockfileSerializeError,
  MAX_DEPTH_EXCEEDED_ERROR_CODE,
  MaxDepthExceededError,
  isLockfileError,
  isLockfileParseError,
  isLockfileSerializeError,
  isMaxDepthExceededError,
  type LockfileErrorCode,
} from "./errors.ts";

export { MAX_ACTION_META_SIZE, parseActionMeta, type ActionMeta } from "./action-meta.ts";

export {
  canonicalPin,
  indexKey,
  isFullSha,
  isValidRef,
  parsePin,
  parsePinV001,
  pinString,
  shortSha,
  type Pin,
} from "./pin.ts";

export {
  actionRefFullName,
  actionRefNwo,
  isLocalReusableWorkflow,
  parseActionRef,
  parseReusableWorkflowRef,
  reusableWorkflowFullName,
  reusableWorkflowNwo,
  type ActionRef,
  type ReusableWorkflowRef,
} from "./uses.ts";

export { splitNwo } from "./nwo.ts";

export {
  isFull,
  isMajorOnly,
  isMutable,
  isStable,
  majorTag,
  minorTag,
  narrows,
  parseSemVer,
  semverGreater,
  upgradeOver,
  type SemVer,
} from "./semver.ts";

export { bestRef, isValidAlgoHex, splitRef } from "./ref.ts";

export {
  LOCKFILE_HEADER,
  canonicalRef,
  serialize,
  type SerializableLockfile,
  type SerializeOptions,
} from "./serialize.ts";

export {
  verifyLocalCoverage,
  verifyLocalCoverageWithLocalActions,
  type VerifyLocalFinding,
  type VerifyLocalFindingKind,
  type VerifyLocalResult,
  type VerifyLocalSeverity,
  type WorkflowUses,
} from "./verify-local.ts";

export {
  expandLocalCompositeUses,
  type LocalActionYmlReader,
  type LocalCompositeExpansionOptions,
  type LocalCompositeExpansionResult,
} from "./local-composites.ts";

export {
  FetchGitHubClient,
  DEFAULT_GITHUB_API_BASE_URL,
  GitHubClientError,
  type FetchGitHubClientOptions,
  type GitHubClient,
  type GitHubClientErrorCode,
  type RepoIdentity,
  type ResolvedRef,
} from "./github/client.ts";

export {
  DEFAULT_MAX_RECURSION_DEPTH,
  DEFAULT_RESOLVE_CONCURRENCY,
  MAX_DEPTH_EXCEEDED_WARNING_CODE,
  MAX_DEPTH_EXCEEDED_WARNING_TYPE,
  resolveLockfile,
  type LockfileResolver,
  type ResolveLockfileFinding,
  type ResolveLockfileFindingKind,
  type ResolveLockfileOptions,
  type ResolveLockfileResult,
  type ResolveLockfileSeverity,
} from "./github/resolve.ts";

export {
  verifyPins,
  type VerifyPinsFinding,
  type VerifyPinsFindingKind,
  type VerifyPinsOptions,
  type VerifyPinsResult,
  type VerifyPinsSeverity,
} from "./github/verify-pins.ts";
