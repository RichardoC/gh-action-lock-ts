"use strict";
/**
 * Lockfile reading: parsing, validation, canonicalization, and compatibility,
 * ported from `github/actions-lockfile` go/pkg/lockfile/{lockfile,compat}.go (MIT).
 *
 * Bytes in, value out: no fs/network. The caller owns I/O.
 *
 * - Structural validity: unknown top-level keys are rejected; version-scoped
 *   required action fields must be present.
 * - Does NOT verify pin integrity or that actions exist on GitHub.
 * - Accepts schema v0.0.1–v0.0.3 and normalizes the in-memory form to
 *   v0.0.3 (the version on the returned file is always LOCKFILE_VERSION).
 * - Dependency keys and workflow entries are canonicalized (lowercased
 *   owner/repo) so lookups by pin text are casing-agnostic. Workflow path
 *   keys are not canonicalized — file paths are case-sensitive.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.MAX_PARSE_SIZE = exports.CLI_NAME = exports.LOCKFILE_PATH = exports.SUPPORTED_LOCKFILE_VERSIONS = exports.LOCKFILE_VERSION = void 0;
exports.defaultPolicy = defaultPolicy;
exports.parse = parse;
exports.parseWithPolicy = parseWithPolicy;
const yaml_1 = require("yaml");
const errors_ts_1 = require("./errors.js");
const pin_ts_1 = require("./pin.js");
const ref_ts_1 = require("./ref.js");
/** Latest lockfile schema version this library writes/normalizes to. */
exports.LOCKFILE_VERSION = "v0.0.3";
/** All schema versions the reader accepts, oldest → newest. */
exports.SUPPORTED_LOCKFILE_VERSIONS = ["v0.0.1", "v0.0.2", "v0.0.3"];
/** Canonical repo-relative location of the dependency lockfile. */
exports.LOCKFILE_PATH = ".github/workflows/actions.lock";
/** Canonical name of the CLI extension that manages lockfiles. */
exports.CLI_NAME = "gh actions-lock";
/** Maximum input size parse() accepts (DoS guard). 1 MiB. */
exports.MAX_PARSE_SIZE = 1 << 20;
/** Policy accepting all versions this library can parse, oldest → latest. */
function defaultPolicy() {
    return {
        min: exports.SUPPORTED_LOCKFILE_VERSIONS[0],
        max: exports.SUPPORTED_LOCKFILE_VERSIONS[exports.SUPPORTED_LOCKFILE_VERSIONS.length - 1],
    };
}
function parseTree(contents) {
    const lc = new yaml_1.LineCounter();
    const doc = (0, yaml_1.parseDocument)(contents, { lineCounter: lc, uniqueKeys: false });
    // With uniqueKeys disabled we own duplicate-key handling entirely: the
    // dependencies map gets a domain-specific positioned error (like the Go
    // reference), everything else a generic one during decode (also matching
    // yaml.v3's Decode behavior).
    const first = doc.errors[0];
    if (first !== undefined) {
        throw new errors_ts_1.LockfileParseError("LOCKFILE_YAML", first.message, {
            ...offsetPos(lc.lineStarts, Array.isArray(first.pos) ? (first.pos[0] ?? -1) : -1),
            cause: first,
        });
    }
    return { doc, lineStarts: lc.lineStarts, root: doc.contents };
}
/** 1-indexed line/column for a byte offset into the parsed document. */
function offsetPos(lineStarts, offset) {
    if (offset < 0 || !lineStarts || lineStarts.length === 0)
        return { line: 0, column: 0 };
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (lineStarts[mid] <= offset)
            lo = mid;
        else
            hi = mid - 1;
    }
    return { line: lo + 1, column: offset - lineStarts[lo] + 1 };
}
function posOf(tree, node) {
    const n = (node ?? null);
    const range = n !== null ? ("range" in n ? n.range : undefined) : undefined;
    const start = Array.isArray(range) ? range[0] : -1;
    return offsetPos(tree.lineStarts, typeof start === "number" ? start : -1);
}
function mapOf(node) {
    return (0, yaml_1.isMap)(node) ? node : undefined;
}
function entryOf(m, key) {
    if (!m)
        return undefined;
    // First match wins at this layer; duplicates are reported separately.
    for (const pair of m.items) {
        if ((0, yaml_1.isScalar)(pair.key) && String(pair.key.value) === key)
            return pair;
    }
    return undefined;
}
/** Node's scalar text for messages; "" when not a scalar with a string-ish value. */
function scalarText(node) {
    return (0, yaml_1.isScalar)(node) ? String(node.value ?? "") : "";
}
function isNull(node) {
    return (0, yaml_1.isScalar)(node) && node.value === null;
}
// ── Public API ───────────────────────────────────────────────────────────────
/**
 * Parse the contents of a lockfile. Pass the text of
 * `.github/workflows/actions.lock` (the LOCKFILE_PATH constant).
 *
 * Checks structural validity — unknown top-level keys are rejected and
 * required action fields must be present — but does not verify pin integrity
 * or that actions exist on GitHub.
 *
 * The optional `paths` scope limits required-field validation to the
 * entries those workflows reference (everything is still parsed and
 * returned). Omit it to validate every entry — the right choice for
 * whole-file tooling.
 */
function parse(contents, ...paths) {
    return parseWithPolicy(contents, defaultPolicy(), ...paths);
}
/** Like parse(), but enforces version bounds [policy.min, policy.max] inclusive. */
function parseWithPolicy(contents, policy, ...paths) {
    if (typeof contents !== "string") {
        throw new errors_ts_1.LockfileParseError("LOCKFILE_YAML", "lockfile contents must be a string");
    }
    // Go compares byte length; only pay for the byte count when chars alone
    // leave enough headroom for multi-byte UTF-8 to cross the threshold.
    let bytes = contents.length;
    if (contents.length > exports.MAX_PARSE_SIZE / 4) {
        bytes = new TextEncoder().encode(contents).length;
    }
    if (bytes > exports.MAX_PARSE_SIZE) {
        throw new errors_ts_1.LockfileParseError("LOCKFILE_TOO_LARGE", `lockfile too large: ${bytes} bytes (max ${exports.MAX_PARSE_SIZE})`);
    }
    const tree = parseTree(contents);
    const root = mapOf(tree.root);
    // Domain-specific duplicate check positioned at the second key, before any
    // generic decode error fires (Go's rejectDuplicateDependencyKeys).
    rejectDuplicateDependencyKeys(tree, root);
    rejectDuplicateKeys(tree, root, "lockfile");
    const version = readVersion(tree, root);
    const workflows = readWorkflows(tree, root);
    const dependencies = readDependencies(tree, root);
    const f = { version, dependencies, workflows };
    if (version === "") {
        throw new errors_ts_1.LockfileParseError("LOCKFILE_MISSING_VERSION", "dependency lockfile version is required", {
            ...posOf(tree, root),
        });
    }
    checkVersionPolicy(tree, version, policy, root);
    validateKnownFieldsVersioned(tree, f, paths, version);
    validateWorkflowPaths(tree, f);
    if (version === "v0.0.1")
        migrateV001Actions(tree, f);
    if (version === "v0.0.1" || version === "v0.0.2")
        migrateLegacyHostnames(f);
    if (version === "v0.0.1") {
        positionedFail(tree, root, "dependencies", canonicalizeActionsV001(f));
        positionedFail(tree, root, "workflows", canonicalizeWorkflowDepsV001(f));
    }
    else {
        positionedFail(tree, root, "dependencies", canonicalizeActions(f));
        positionedFail(tree, root, "workflows", canonicalizeWorkflowDependencies(f));
    }
    const cycle = detectUsesCycle(f);
    if (cycle !== undefined) {
        throw new errors_ts_1.LockfileParseError("LOCKFILE_USES_CYCLE", `uses cycle detected at dependency "${cycle}"`, {
            ...keyPositionOf(tree, root, ["dependencies", cycle]),
        });
    }
    // Normalize to the latest version: the in-memory lockfile always
    // represents the current schema regardless of what was on disk.
    return {
        version: exports.LOCKFILE_VERSION,
        dependencies: f.dependencies,
        workflows: f.workflows,
        position: (...path) => positionAlong(tree, root, path, false),
        keyPosition: (...path) => positionAlong(tree, root, path, true),
    };
}
/** Run a canonicalizer; on failure throw positioned at the offending source key. */
function positionedFail(tree, root, section, failure) {
    if (failure !== undefined) {
        const pos = keyPositionOf(tree, root, [section, failure.key]);
        throw new errors_ts_1.LockfileParseError("LOCKFILE_INVALID_PIN", failure.message, pos);
    }
}
function keyPositionOf(tree, root, path) {
    const [section, key] = path;
    const sectionEntry = root ? entryOf(root, section) : undefined;
    const sectionMap = sectionEntry ? mapOf(sectionEntry.value) : undefined;
    const pair = sectionMap ? entryOf(sectionMap, key) : undefined;
    return pair !== undefined ? posOf(tree, pair.key) : { line: 0, column: 0 };
}
function positionAlong(tree, root, path, wantKey) {
    if (path.length === 0 || !root)
        return { line: 0, column: 0 };
    let map = root;
    let pair;
    for (const seg of path) {
        pair = entryOf(map, seg);
        if (pair === undefined)
            return { line: 0, column: 0 };
        map = mapOf(pair.value) ?? map;
    }
    if (pair === undefined)
        return { line: 0, column: 0 };
    return posOf(tree, wantKey ? pair.key : pair.value);
}
// ── Decode helpers ────────────────────────────────────────────────────────────
function decodeError(tree, node, into) {
    return new errors_ts_1.LockfileParseError("LOCKFILE_YAML", `cannot unmarshal into ${into}`, posOf(tree, node));
}
function readVersion(tree, root) {
    const entry = root ? entryOf(root, "version") : undefined;
    const node = entry?.value;
    if (!(0, yaml_1.isScalar)(node) || isNull(node))
        return "";
    if (typeof node.value !== "string")
        throw decodeError(tree, node, "string");
    return node.value;
}
function readWorkflows(tree, root) {
    const out = new Map();
    const entry = root ? entryOf(root, "workflows") : undefined;
    if (!entry)
        return out;
    const map = mapOf(entry.value);
    if (!map) {
        if (isNull(entry.value))
            return out;
        throw decodeError(tree, entry.value, "map");
    }
    rejectDuplicateKeys(tree, map, "workflows");
    for (const pair of map.items) {
        if (!(0, yaml_1.isScalar)(pair.key) || typeof pair.key.value !== "string") {
            throw decodeError(tree, pair.key, "string");
        }
        const key = pair.key.value;
        const value = pair.value;
        const pins = [];
        if ((0, yaml_1.isSeq)(value)) {
            for (const item of value.items) {
                if (!(0, yaml_1.isScalar)(item) || typeof item.value !== "string")
                    throw decodeError(tree, item, "string");
                pins.push(item.value);
            }
        }
        else if (!isNull(value)) {
            throw decodeError(tree, value, "sequence");
        }
        if (!out.has(key))
            out.set(key, pins);
    }
    return out;
}
function readDependencies(tree, root) {
    const out = new Map();
    const entry = root ? entryOf(root, "dependencies") : undefined;
    if (!entry)
        return out;
    const map = mapOf(entry.value);
    if (!map) {
        if (isNull(entry.value))
            return out;
        throw decodeError(tree, entry.value, "map");
    }
    for (const pair of map.items) {
        if (!(0, yaml_1.isScalar)(pair.key) || typeof pair.key.value !== "string") {
            throw decodeError(tree, pair.key, "string");
        }
        const key = pair.key.value;
        const value = pair.value;
        // Unknown fields (incl. v0.0.1 tag/branch) are dropped here, exactly as
        // Go's struct decode does; the version-scoped validator rejects them.
        const action = {};
        if ((0, yaml_1.isMap)(value)) {
            for (const field of value.items) {
                if (!(0, yaml_1.isScalar)(field.key) || typeof field.key.value !== "string") {
                    throw decodeError(tree, field.key, "string");
                }
                const name = field.key.value;
                const fv = field.value;
                if (name === "uses") {
                    const uses = [];
                    if ((0, yaml_1.isSeq)(fv)) {
                        for (const item of fv.items) {
                            if (!(0, yaml_1.isScalar)(item) || typeof item.value !== "string")
                                throw decodeError(tree, item, "string");
                            uses.push(item.value);
                        }
                    }
                    else if (!isNull(fv)) {
                        throw decodeError(tree, fv, "sequence");
                    }
                    action.uses = uses;
                }
                else if (name === "owner_id" || name === "repo_id") {
                    if ((0, yaml_1.isScalar)(fv) && typeof fv.value === "number") {
                        const n = fv.value;
                        if (!Number.isSafeInteger(n))
                            throw decodeError(tree, fv, "int");
                        action[name] = n;
                    }
                    else {
                        // yaml.v3 also accepts quoted digit strings into int64? no — !!str
                        // into int errors. Keep parity: only plain numbers.
                        if (!isNull(fv))
                            throw decodeError(tree, fv, "int");
                    }
                }
                else if (name === "hostname" || name === "ref" || name === "commit") {
                    if ((0, yaml_1.isScalar)(fv) && typeof fv.value === "string") {
                        action[name] = fv.value;
                    }
                    else if (!isNull(fv)) {
                        throw decodeError(tree, fv, "string");
                    }
                }
                // ignore tag/branch and other unknowns; validation rejects them
            }
        }
        else if (!isNull(value)) {
            throw decodeError(tree, value, "action");
        }
        if (!out.has(key))
            out.set(key, action);
    }
    return out;
}
// ── Duplicate keys ───────────────────────────────────────────────────────────
/** Any-scalar-text duplicate key check for maps decoded outside dependencies. */
function rejectDuplicateKeys(tree, map, what) {
    if (!map)
        return;
    const seen = new Set();
    for (const pair of map.items) {
        if (!(0, yaml_1.isScalar)(pair.key))
            continue;
        const value = String(pair.key.value ?? "");
        if (seen.has(value)) {
            throw new errors_ts_1.LockfileParseError("LOCKFILE_DUPLICATE_KEY", `mapping key "${value}" already defined in ${what}`, posOf(tree, pair.key));
        }
        seen.add(value);
    }
}
/**
 * Domain-specific duplicate check for the dependencies map: only compares
 * real string scalar keys (aliases/non-scalars defer to the generic decode
 * error), positioned at the second occurrence.
 */
function rejectDuplicateDependencyKeys(tree, root) {
    const entry = root ? entryOf(root, "dependencies") : undefined;
    const deps = entry ? mapOf(entry.value) : undefined;
    if (!deps)
        return;
    const seen = new Map();
    for (const pair of deps.items) {
        const k = pair.key;
        if (!(0, yaml_1.isScalar)(k) || typeof k.value !== "string")
            continue;
        const value = k.value;
        const first = seen.get(value);
        if (first !== undefined) {
            throw new errors_ts_1.LockfileParseError("LOCKFILE_DUPLICATE_KEY", `duplicate dependency key "${value}" in lockfile dependencies (first defined at line ${first})`, posOf(tree, k));
        }
        seen.set(value, posOf(tree, k).line);
    }
}
// ── Version policy ────────────────────────────────────────────────────────────
const canonicalHostnameRe = /^(github\.com|[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com)$/;
const schemaVersionRe = /^v?(\d+)\.(\d+)\.(\d+)$/;
function isKnownVersion(v) {
    return exports.SUPPORTED_LOCKFILE_VERSIONS.includes(v);
}
/** True when `actual` is well-formed and strictly greater than `supported`. */
function isFutureVersion(actual, supported) {
    const a = parseSchemaVersion(actual);
    if (!a)
        return false;
    const s = parseSchemaVersion(supported);
    if (!s)
        return false;
    for (let i = 0; i < 3; i++) {
        if (a[i] !== s[i])
            return a[i] > s[i];
    }
    return false;
}
function parseSchemaVersion(v) {
    const m = schemaVersionRe.exec(v);
    if (!m)
        return undefined;
    return [Number(m[1]), Number(m[2]), Number(m[3])];
}
function versionLessThan(a, b) {
    return isFutureVersion(b, a);
}
function checkVersionPolicy(tree, version, policy, root) {
    void tree;
    void root;
    if (!isKnownVersion(version)) {
        if (isFutureVersion(version, policy.max)) {
            throw new errors_ts_1.LockfileParseError("LOCKFILE_FUTURE_VERSION", `lockfile version ${version} is newer than this binary supports (${policy.max}); ` +
                `upgrade the tool that reads this lockfile to a build that supports ${version}`);
        }
        throw new errors_ts_1.LockfileParseError("LOCKFILE_UNKNOWN_VERSION", `unsupported dependency lockfile version "${version}"`);
    }
    if (versionLessThan(version, policy.min)) {
        throw new errors_ts_1.LockfileParseError("LOCKFILE_UNSUPPORTED_VERSION", `lockfile version ${version} is older than this consumer supports (minimum ${policy.min}); ` +
            `regenerate the lockfile with a newer CLI`);
    }
    if (versionLessThan(policy.max, version)) {
        throw new errors_ts_1.LockfileParseError("LOCKFILE_FUTURE_VERSION", `lockfile version ${version} is newer than this consumer supports (maximum ${policy.max}); ` +
            `upgrade the tool that reads this lockfile`);
    }
}
// ── Structural validation ─────────────────────────────────────────────────────
const allowedFileKeys = new Set(["version", "workflows", "dependencies"]);
const allowedActionKeysV001 = new Set(["tag", "branch", "commit", "owner_id", "repo_id", "uses"]);
const allowedActionKeysV002 = new Set(["ref", "commit", "owner_id", "repo_id", "uses"]);
const allowedActionKeysV003 = new Set(["hostname", "ref", "commit", "owner_id", "repo_id", "uses"]);
const requiredActionKeysV001 = ["commit", "owner_id", "repo_id"];
const requiredActionKeysV002 = ["ref", "commit", "owner_id", "repo_id"];
const nonEmptyStringKeys = new Set(["hostname", "ref", "commit"]);
const positiveIntKeys = new Set(["owner_id", "repo_id"]);
function scopedDuplicateFields(tree, actionMap, dep) {
    void tree;
    void dep;
    rejectDuplicateKeys(tree, actionMap, `action for dependency "${dep}"`);
}
function validateKnownFieldsVersioned(tree, f, paths, version) {
    const root = mapOf(tree.root);
    if (!root)
        return;
    for (const pair of root.items) {
        const value = scalarText(pair.key);
        if (!allowedFileKeys.has(value)) {
            throw new errors_ts_1.LockfileParseError("LOCKFILE_UNKNOWN_FILE_FIELD", `unknown lockfile field "${value}"`, posOf(tree, pair.key));
        }
    }
    const depsEntry = entryOf(root, "dependencies");
    const deps = depsEntry ? mapOf(depsEntry.value) : undefined;
    if (!deps)
        return;
    const allowed = version === "v0.0.1" ? allowedActionKeysV001 : version === "v0.0.2" ? allowedActionKeysV002 : allowedActionKeysV003;
    const required = version === "v0.0.1" ? requiredActionKeysV001 : requiredActionKeysV002;
    const inScope = scopedDependencyPins(f, paths, version);
    for (const pair of deps.items) {
        const pinKey = scalarText(pair.key);
        if (inScope !== undefined && !inScope.has(canonicalPinForVersion(pinKey, version)))
            continue;
        const actionMap = mapOf(pair.value);
        if (!actionMap) {
            throw new errors_ts_1.LockfileParseError("LOCKFILE_NOT_A_MAPPING", `action metadata for dependency "${pinKey}" must be a mapping`, posOf(tree, pair.value));
        }
        scopedDuplicateFields(tree, actionMap, pinKey);
        const present = new Set();
        for (const field of actionMap.items) {
            const name = scalarText(field.key);
            if (!allowed.has(name)) {
                throw new errors_ts_1.LockfileParseError("LOCKFILE_UNKNOWN_ACTION_FIELD", `unknown action field "${name}" for dependency "${pinKey}"`, posOf(tree, field.key));
            }
            present.add(name);
        }
        for (const req of required) {
            if (!present.has(req)) {
                throw new errors_ts_1.LockfileParseError("LOCKFILE_MISSING_ACTION_FIELD", `missing required action field "${req}" for dependency "${pinKey}"`, posOf(tree, pair.key));
            }
        }
        rejectZeroValues(tree, actionMap, pinKey);
        if (version !== "v0.0.1") {
            rejectKeyRefMismatch(tree, actionMap, pinKey);
            rejectFullShaCommitMismatch(tree, actionMap, pinKey);
        }
    }
}
/** BFS over the uses graph from the requested workflow paths. */
function scopedDependencyPins(f, paths, version) {
    if (paths.length === 0)
        return undefined;
    const actionsByPin = new Map();
    for (const [key, action] of f.dependencies) {
        const pin = canonicalPinForVersion(key, version);
        const list = actionsByPin.get(pin) ?? [];
        list.push(action);
        actionsByPin.set(pin, list);
    }
    const inScope = new Set();
    const pending = [];
    for (const path of paths) {
        for (const pin of f.workflows.get(path) ?? [])
            pending.push(canonicalPinForVersion(pin, version));
    }
    while (pending.length > 0) {
        const pin = pending.pop();
        if (inScope.has(pin))
            continue;
        inScope.add(pin);
        for (const action of actionsByPin.get(pin) ?? []) {
            for (const used of action.uses ?? [])
                pending.push(canonicalPinForVersion(used, version));
        }
    }
    return inScope;
}
function canonicalPinForVersion(value, version) {
    const pin = version === "v0.0.1" ? (0, pin_ts_1.parsePinV001)(value) : (0, pin_ts_1.parsePin)(value);
    return pin !== undefined ? (0, pin_ts_1.pinString)(pin) : value;
}
function rejectZeroValues(tree, actionMap, dep) {
    for (const field of actionMap.items) {
        const name = scalarText(field.key);
        const val = field.value;
        if (name === "hostname" && (!(0, yaml_1.isScalar)(val) || typeof val.value !== "string")) {
            throw new errors_ts_1.LockfileParseError("LOCKFILE_INVALID_FIELD_VALUE", `action field "hostname" must be a string for dependency "${dep}"`, posOf(tree, val));
        }
        if (nonEmptyStringKeys.has(name) && scalarText(val) === "" && !isNull(val)) {
            if (name === "hostname" && isNull(val))
                continue;
            throw new errors_ts_1.LockfileParseError("LOCKFILE_EMPTY_FIELD", `action field "${name}" must not be empty for dependency "${dep}"`, posOf(tree, val));
        }
        if ((name === "hostname" || name === "ref" || name === "commit") && isNull(val)) {
            // null values decode to absent/zero Go values; the required check (via
            // presence) already ran, so treat null non-required fields as absent.
            continue;
        }
        if (name === "hostname" && !canonicalHostnameRe.test(scalarText(val))) {
            throw new errors_ts_1.LockfileParseError("LOCKFILE_INVALID_FIELD_VALUE", `action field "hostname" must be "github.com" or a lowercase canonical GHE tenant hostname for dependency "${dep}", got "${scalarText(val)}"`, posOf(tree, val));
        }
        if (name === "commit" && !isNull(val)) {
            const value = scalarText(val);
            if (value !== "" && !(0, ref_ts_1.isValidAlgoHex)(value)) {
                throw new errors_ts_1.LockfileParseError("LOCKFILE_INVALID_FIELD_VALUE", `action field "commit" must be an algo-hex digest (e.g. "sha1-abc...") for dependency "${dep}", got "${value}"`, posOf(tree, val));
            }
        }
        if (positiveIntKeys.has(name)) {
            const n = (0, yaml_1.isScalar)(val) ? Number(val.value) : NaN;
            if (!Number.isSafeInteger(n) || n <= 0) {
                throw new errors_ts_1.LockfileParseError("LOCKFILE_INVALID_FIELD_VALUE", `action field "${name}" must be a positive integer for dependency "${dep}"`, posOf(tree, val));
            }
        }
    }
}
function rejectKeyRefMismatch(tree, actionMap, pinKeyRaw) {
    const pin = (0, pin_ts_1.parsePin)(pinKeyRaw);
    if (!pin)
        return;
    for (const field of actionMap.items) {
        if (scalarText(field.key) !== "ref")
            continue;
        const value = scalarText(field.value);
        if (value !== "" && value !== pin.ref) {
            // When the pin key ref is a full SHA, the body ref is the discovered
            // symbolic ref (tag/branch) — mismatch is expected.
            if ((0, pin_ts_1.isFullSha)(pin.ref))
                continue;
            throw new errors_ts_1.LockfileParseError("LOCKFILE_KEY_REF_MISMATCH", `action body ref "${value}" does not match pin key ref "${pin.ref}" for dependency "${pinKeyRaw}"`, posOf(tree, field.value));
        }
    }
}
function rejectFullShaCommitMismatch(tree, actionMap, pinKeyRaw) {
    const pin = (0, pin_ts_1.parsePin)(pinKeyRaw);
    if (!pin || !(0, pin_ts_1.isFullSha)(pin.ref))
        return;
    for (const field of actionMap.items) {
        if (scalarText(field.key) !== "commit")
            continue;
        const value = scalarText(field.value);
        if (value === "")
            return;
        const dashIdx = value.indexOf("-");
        if (dashIdx <= 0 || dashIdx === value.length - 1)
            return; // malformed; digest check reports
        const commitHex = value.slice(dashIdx + 1).toLowerCase();
        if (pin.ref.toLowerCase() !== commitHex) {
            throw new errors_ts_1.LockfileParseError("LOCKFILE_COMMIT_SHA_MISMATCH", `pin key ref is a full SHA (${(0, pin_ts_1.shortSha)(pin.ref)}) but commit digest "${value}" does not match for dependency "${pinKeyRaw}"`, posOf(tree, field.value));
        }
    }
}
function validateWorkflowPaths(tree, f) {
    const root = mapOf(tree.root);
    const workflowsEntry = root ? entryOf(root, "workflows") : undefined;
    const workflowsNode = workflowsEntry ? mapOf(workflowsEntry.value) : undefined;
    for (const key of f.workflows.keys()) {
        const err = checkWorkflowPathKey(key);
        if (err !== undefined) {
            const pair = workflowsNode ? entryOf(workflowsNode, key) : undefined;
            throw new errors_ts_1.LockfileParseError("LOCKFILE_INVALID_WORKFLOW_PATH", err, posOf(tree, pair?.key));
        }
    }
}
function checkWorkflowPathKey(p) {
    if (p === "")
        return "workflow path key must not be empty";
    if (p.startsWith("/"))
        return `workflow path key must be repo-relative, not absolute: "${p}"`;
    for (const c of p) {
        const code = c.codePointAt(0);
        if (code <= 0x1f || code === 0x7f)
            return `workflow path key contains control characters: "${p}"`;
        if (c === "\\" || c === ":")
            return `workflow path key contains invalid character "${c}": "${p}"`;
    }
    for (const seg of p.split("/")) {
        if (seg === "..")
            return `workflow path key contains path traversal: "${p}"`;
    }
    return undefined;
}
// ── Canonicalization & legacy migration ───────────────────────────────────────
function equalAction(a, b) {
    if (a.hostname !== b.hostname || a.ref !== b.ref || a.commit !== b.commit || a.owner_id !== b.owner_id || a.repo_id !== b.repo_id) {
        return false;
    }
    const au = a.uses ?? [];
    const bu = b.uses ?? [];
    if (au.length !== bu.length)
        return false;
    for (let i = 0; i < au.length; i++)
        if (au[i] !== bu[i])
            return false;
    return true;
}
function canonicalizeActions(f) {
    if (f.dependencies.size === 0)
        return undefined;
    const out = new Map();
    for (const [key, action] of f.dependencies) {
        const pin = (0, pin_ts_1.parsePin)(key);
        if (!pin) {
            return { section: "dependencies", key, message: `dependency key "${key}" is not a valid pin (expected OWNER/REPO@REF)` };
        }
        const canonical = (0, pin_ts_1.pinString)(pin);
        if ((action.uses ?? []).length > 0) {
            const canonUses = [];
            for (const u of action.uses) {
                const uPin = (0, pin_ts_1.parsePin)(u);
                if (!uPin) {
                    return {
                        section: "dependencies",
                        key,
                        message: `uses entry "${u}" in dependency "${key}" is not a valid pin (expected OWNER/REPO@REF)`,
                    };
                }
                canonUses.push((0, pin_ts_1.pinString)(uPin));
            }
            action.uses = canonUses;
        }
        const existing = out.get(canonical);
        if (existing !== undefined) {
            if (!equalAction(existing, action)) {
                return {
                    section: "dependencies",
                    key,
                    message: `duplicate action key "${canonical}" after canonicalization with differing metadata`,
                };
            }
            continue;
        }
        out.set(canonical, action);
    }
    f.dependencies = out;
    return undefined;
}
function canonicalizeWorkflowDependencies(f) {
    for (const [path, deps] of f.workflows) {
        if (deps.length === 0)
            continue;
        const canonicalized = [];
        for (const dep of deps) {
            const pin = (0, pin_ts_1.parsePin)(dep);
            if (!pin) {
                return {
                    section: "workflows",
                    key: path,
                    message: `workflow "${path}" dependency "${dep}" is not a valid pin (expected OWNER/REPO@REF)`,
                };
            }
            canonicalized.push((0, pin_ts_1.pinString)(pin));
        }
        f.workflows.set(path, canonicalized);
    }
    return undefined;
}
function canonicalizeActionsV001(f) {
    if (f.dependencies.size === 0)
        return undefined;
    const out = new Map();
    for (const [key, action] of f.dependencies) {
        const pin = (0, pin_ts_1.parsePinV001)(key);
        if (!pin)
            return { section: "dependencies", key, message: `dependency key "${key}" is not a valid v0.0.1 pin` };
        const canonical = (0, pin_ts_1.pinString)(pin);
        if ((action.uses ?? []).length > 0) {
            const canonUses = [];
            for (const u of action.uses) {
                const uPin = (0, pin_ts_1.parsePinV001)(u);
                if (!uPin) {
                    return {
                        section: "dependencies",
                        key,
                        message: `uses entry "${u}" in dependency "${key}" is not a valid v0.0.1 pin`,
                    };
                }
                canonUses.push((0, pin_ts_1.pinString)(uPin));
            }
            action.uses = canonUses;
        }
        const existing = out.get(canonical);
        if (existing !== undefined) {
            if (!equalAction(existing, action)) {
                return {
                    section: "dependencies",
                    key,
                    message: `duplicate action key "${canonical}" after canonicalization with differing metadata`,
                };
            }
            continue;
        }
        out.set(canonical, action);
    }
    f.dependencies = out;
    return undefined;
}
function canonicalizeWorkflowDepsV001(f) {
    for (const [path, deps] of f.workflows) {
        if (deps.length === 0)
            continue;
        const canonicalized = [];
        for (const dep of deps) {
            const pin = (0, pin_ts_1.parsePinV001)(dep);
            if (!pin)
                return { section: "workflows", key: path, message: `workflow "${path}" dependency "${dep}" is not a valid v0.0.1 pin` };
            canonicalized.push((0, pin_ts_1.pinString)(pin));
        }
        f.workflows.set(path, canonicalized);
    }
    return undefined;
}
function migrateLegacyHostnames(f) {
    for (const [key, action] of f.dependencies) {
        action.hostname = "github.com";
        f.dependencies.set(key, action);
    }
}
/** Populate Action.ref from v0.0.1 tag/branch fields. */
function migrateV001Actions(tree, f) {
    const root = mapOf(tree.root);
    if (!root)
        return;
    const depsEntry = entryOf(root, "dependencies");
    const deps = depsEntry ? mapOf(depsEntry.value) : undefined;
    if (!deps)
        return;
    for (const pair of deps.items) {
        const pinKey = scalarText(pair.key);
        const actionNode = mapOf(pair.value);
        if (!actionNode)
            continue;
        let tag = "";
        let branch = "";
        for (const field of actionNode.items) {
            const name = scalarText(field.key);
            if (name === "tag")
                tag = scalarText(field.value);
            if (name === "branch")
                branch = scalarText(field.value);
        }
        let ref = (0, ref_ts_1.bestRef)(tag, branch);
        if (ref === "") {
            const pin = (0, pin_ts_1.parsePinV001)(pinKey);
            ref = pin !== undefined ? pin.ref : "";
        }
        const a = f.dependencies.get(pinKey);
        if (a !== undefined && a.ref === undefined) {
            a.ref = ref === "" ? undefined : ref;
        }
    }
}
/** Three-colour DFS cycle detection over the action uses graph. */
function detectUsesCycle(f) {
    const grey = 1;
    const black = 2;
    const color = new Map();
    let cycleKey;
    const visit = (key) => {
        if (color.get(key) === grey) {
            cycleKey = key;
            return true;
        }
        if (color.get(key) === black)
            return false;
        color.set(key, grey);
        const action = f.dependencies.get(key);
        if (action !== undefined) {
            for (const dep of action.uses ?? []) {
                if (visit(dep)) {
                    if (cycleKey === undefined)
                        cycleKey = key;
                    return true;
                }
            }
        }
        color.set(key, black);
        return false;
    };
    for (const key of f.dependencies.keys()) {
        if (visit(key))
            return cycleKey;
    }
    return undefined;
}
//# sourceMappingURL=lockfile.js.map