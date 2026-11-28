"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.serialize = exports.canonicalRef = exports.LOCKFILE_HEADER = exports.splitRef = exports.isValidAlgoHex = exports.bestRef = exports.upgradeOver = exports.semverGreater = exports.parseSemVer = exports.narrows = exports.minorTag = exports.majorTag = exports.isStable = exports.isMutable = exports.isMajorOnly = exports.isFull = exports.splitNwo = exports.reusableWorkflowNwo = exports.reusableWorkflowFullName = exports.parseReusableWorkflowRef = exports.parseActionRef = exports.isLocalReusableWorkflow = exports.actionRefNwo = exports.actionRefFullName = exports.shortSha = exports.pinString = exports.parsePinV001 = exports.parsePin = exports.isValidRef = exports.isFullSha = exports.indexKey = exports.canonicalPin = exports.parseActionMeta = exports.MAX_ACTION_META_SIZE = exports.isMaxDepthExceededError = exports.isLockfileSerializeError = exports.isLockfileParseError = exports.isLockfileError = exports.MaxDepthExceededError = exports.MAX_DEPTH_EXCEEDED_ERROR_CODE = exports.LockfileSerializeError = exports.LockfileParseError = exports.parseWithPolicy = exports.parse = exports.defaultPolicy = exports.SUPPORTED_LOCKFILE_VERSIONS = exports.MAX_PARSE_SIZE = exports.LOCKFILE_VERSION = exports.LOCKFILE_PATH = exports.CLI_NAME = void 0;
exports.verifyPins = exports.resolveLockfile = exports.MAX_DEPTH_EXCEEDED_WARNING_TYPE = exports.MAX_DEPTH_EXCEEDED_WARNING_CODE = exports.DEFAULT_RESOLVE_CONCURRENCY = exports.DEFAULT_MAX_RECURSION_DEPTH = exports.GitHubClientError = exports.DEFAULT_GITHUB_API_BASE_URL = exports.FetchGitHubClient = exports.verifyLocalCoverage = void 0;
var lockfile_ts_1 = require("./lockfile.js");
Object.defineProperty(exports, "CLI_NAME", { enumerable: true, get: function () { return lockfile_ts_1.CLI_NAME; } });
Object.defineProperty(exports, "LOCKFILE_PATH", { enumerable: true, get: function () { return lockfile_ts_1.LOCKFILE_PATH; } });
Object.defineProperty(exports, "LOCKFILE_VERSION", { enumerable: true, get: function () { return lockfile_ts_1.LOCKFILE_VERSION; } });
Object.defineProperty(exports, "MAX_PARSE_SIZE", { enumerable: true, get: function () { return lockfile_ts_1.MAX_PARSE_SIZE; } });
Object.defineProperty(exports, "SUPPORTED_LOCKFILE_VERSIONS", { enumerable: true, get: function () { return lockfile_ts_1.SUPPORTED_LOCKFILE_VERSIONS; } });
Object.defineProperty(exports, "defaultPolicy", { enumerable: true, get: function () { return lockfile_ts_1.defaultPolicy; } });
Object.defineProperty(exports, "parse", { enumerable: true, get: function () { return lockfile_ts_1.parse; } });
Object.defineProperty(exports, "parseWithPolicy", { enumerable: true, get: function () { return lockfile_ts_1.parseWithPolicy; } });
var errors_ts_1 = require("./errors.js");
Object.defineProperty(exports, "LockfileParseError", { enumerable: true, get: function () { return errors_ts_1.LockfileParseError; } });
Object.defineProperty(exports, "LockfileSerializeError", { enumerable: true, get: function () { return errors_ts_1.LockfileSerializeError; } });
Object.defineProperty(exports, "MAX_DEPTH_EXCEEDED_ERROR_CODE", { enumerable: true, get: function () { return errors_ts_1.MAX_DEPTH_EXCEEDED_ERROR_CODE; } });
Object.defineProperty(exports, "MaxDepthExceededError", { enumerable: true, get: function () { return errors_ts_1.MaxDepthExceededError; } });
Object.defineProperty(exports, "isLockfileError", { enumerable: true, get: function () { return errors_ts_1.isLockfileError; } });
Object.defineProperty(exports, "isLockfileParseError", { enumerable: true, get: function () { return errors_ts_1.isLockfileParseError; } });
Object.defineProperty(exports, "isLockfileSerializeError", { enumerable: true, get: function () { return errors_ts_1.isLockfileSerializeError; } });
Object.defineProperty(exports, "isMaxDepthExceededError", { enumerable: true, get: function () { return errors_ts_1.isMaxDepthExceededError; } });
var action_meta_ts_1 = require("./action-meta.js");
Object.defineProperty(exports, "MAX_ACTION_META_SIZE", { enumerable: true, get: function () { return action_meta_ts_1.MAX_ACTION_META_SIZE; } });
Object.defineProperty(exports, "parseActionMeta", { enumerable: true, get: function () { return action_meta_ts_1.parseActionMeta; } });
var pin_ts_1 = require("./pin.js");
Object.defineProperty(exports, "canonicalPin", { enumerable: true, get: function () { return pin_ts_1.canonicalPin; } });
Object.defineProperty(exports, "indexKey", { enumerable: true, get: function () { return pin_ts_1.indexKey; } });
Object.defineProperty(exports, "isFullSha", { enumerable: true, get: function () { return pin_ts_1.isFullSha; } });
Object.defineProperty(exports, "isValidRef", { enumerable: true, get: function () { return pin_ts_1.isValidRef; } });
Object.defineProperty(exports, "parsePin", { enumerable: true, get: function () { return pin_ts_1.parsePin; } });
Object.defineProperty(exports, "parsePinV001", { enumerable: true, get: function () { return pin_ts_1.parsePinV001; } });
Object.defineProperty(exports, "pinString", { enumerable: true, get: function () { return pin_ts_1.pinString; } });
Object.defineProperty(exports, "shortSha", { enumerable: true, get: function () { return pin_ts_1.shortSha; } });
var uses_ts_1 = require("./uses.js");
Object.defineProperty(exports, "actionRefFullName", { enumerable: true, get: function () { return uses_ts_1.actionRefFullName; } });
Object.defineProperty(exports, "actionRefNwo", { enumerable: true, get: function () { return uses_ts_1.actionRefNwo; } });
Object.defineProperty(exports, "isLocalReusableWorkflow", { enumerable: true, get: function () { return uses_ts_1.isLocalReusableWorkflow; } });
Object.defineProperty(exports, "parseActionRef", { enumerable: true, get: function () { return uses_ts_1.parseActionRef; } });
Object.defineProperty(exports, "parseReusableWorkflowRef", { enumerable: true, get: function () { return uses_ts_1.parseReusableWorkflowRef; } });
Object.defineProperty(exports, "reusableWorkflowFullName", { enumerable: true, get: function () { return uses_ts_1.reusableWorkflowFullName; } });
Object.defineProperty(exports, "reusableWorkflowNwo", { enumerable: true, get: function () { return uses_ts_1.reusableWorkflowNwo; } });
var nwo_ts_1 = require("./nwo.js");
Object.defineProperty(exports, "splitNwo", { enumerable: true, get: function () { return nwo_ts_1.splitNwo; } });
var semver_ts_1 = require("./semver.js");
Object.defineProperty(exports, "isFull", { enumerable: true, get: function () { return semver_ts_1.isFull; } });
Object.defineProperty(exports, "isMajorOnly", { enumerable: true, get: function () { return semver_ts_1.isMajorOnly; } });
Object.defineProperty(exports, "isMutable", { enumerable: true, get: function () { return semver_ts_1.isMutable; } });
Object.defineProperty(exports, "isStable", { enumerable: true, get: function () { return semver_ts_1.isStable; } });
Object.defineProperty(exports, "majorTag", { enumerable: true, get: function () { return semver_ts_1.majorTag; } });
Object.defineProperty(exports, "minorTag", { enumerable: true, get: function () { return semver_ts_1.minorTag; } });
Object.defineProperty(exports, "narrows", { enumerable: true, get: function () { return semver_ts_1.narrows; } });
Object.defineProperty(exports, "parseSemVer", { enumerable: true, get: function () { return semver_ts_1.parseSemVer; } });
Object.defineProperty(exports, "semverGreater", { enumerable: true, get: function () { return semver_ts_1.semverGreater; } });
Object.defineProperty(exports, "upgradeOver", { enumerable: true, get: function () { return semver_ts_1.upgradeOver; } });
var ref_ts_1 = require("./ref.js");
Object.defineProperty(exports, "bestRef", { enumerable: true, get: function () { return ref_ts_1.bestRef; } });
Object.defineProperty(exports, "isValidAlgoHex", { enumerable: true, get: function () { return ref_ts_1.isValidAlgoHex; } });
Object.defineProperty(exports, "splitRef", { enumerable: true, get: function () { return ref_ts_1.splitRef; } });
var serialize_ts_1 = require("./serialize.js");
Object.defineProperty(exports, "LOCKFILE_HEADER", { enumerable: true, get: function () { return serialize_ts_1.LOCKFILE_HEADER; } });
Object.defineProperty(exports, "canonicalRef", { enumerable: true, get: function () { return serialize_ts_1.canonicalRef; } });
Object.defineProperty(exports, "serialize", { enumerable: true, get: function () { return serialize_ts_1.serialize; } });
var verify_local_ts_1 = require("./verify-local.js");
Object.defineProperty(exports, "verifyLocalCoverage", { enumerable: true, get: function () { return verify_local_ts_1.verifyLocalCoverage; } });
var client_ts_1 = require("./github/client.js");
Object.defineProperty(exports, "FetchGitHubClient", { enumerable: true, get: function () { return client_ts_1.FetchGitHubClient; } });
Object.defineProperty(exports, "DEFAULT_GITHUB_API_BASE_URL", { enumerable: true, get: function () { return client_ts_1.DEFAULT_GITHUB_API_BASE_URL; } });
Object.defineProperty(exports, "GitHubClientError", { enumerable: true, get: function () { return client_ts_1.GitHubClientError; } });
var resolve_ts_1 = require("./github/resolve.js");
Object.defineProperty(exports, "DEFAULT_MAX_RECURSION_DEPTH", { enumerable: true, get: function () { return resolve_ts_1.DEFAULT_MAX_RECURSION_DEPTH; } });
Object.defineProperty(exports, "DEFAULT_RESOLVE_CONCURRENCY", { enumerable: true, get: function () { return resolve_ts_1.DEFAULT_RESOLVE_CONCURRENCY; } });
Object.defineProperty(exports, "MAX_DEPTH_EXCEEDED_WARNING_CODE", { enumerable: true, get: function () { return resolve_ts_1.MAX_DEPTH_EXCEEDED_WARNING_CODE; } });
Object.defineProperty(exports, "MAX_DEPTH_EXCEEDED_WARNING_TYPE", { enumerable: true, get: function () { return resolve_ts_1.MAX_DEPTH_EXCEEDED_WARNING_TYPE; } });
Object.defineProperty(exports, "resolveLockfile", { enumerable: true, get: function () { return resolve_ts_1.resolveLockfile; } });
var verify_pins_ts_1 = require("./github/verify-pins.js");
Object.defineProperty(exports, "verifyPins", { enumerable: true, get: function () { return verify_pins_ts_1.verifyPins; } });
//# sourceMappingURL=index.js.map