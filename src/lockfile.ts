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

import {
  isMap,
  isScalar,
  isSeq,
  LineCounter,
  parseDocument,
  Scalar,
  YAMLMap,
  YAMLSeq,
  type Document,
  type Node,
  type Pair,
} from "yaml";

import { LockfileParseError, type LockfileErrorCode } from "./errors.ts";
import { isFullSha, parsePin, parsePinV001, pinString, shortSha } from "./pin.ts";
import { bestRef, isValidAlgoHex } from "./ref.ts";

/** Latest lockfile schema version this library writes/normalizes to. */
export const LOCKFILE_VERSION = "v0.0.3";
/** All schema versions the reader accepts, oldest → newest. */
export const SUPPORTED_LOCKFILE_VERSIONS = ["v0.0.1", "v0.0.2", "v0.0.3"] as const;
/** Canonical repo-relative location of the dependency lockfile. */
export const LOCKFILE_PATH = ".github/workflows/actions.lock";
/** Canonical name of the CLI extension that manages lockfiles. */
export const CLI_NAME = "gh actions-lock";
/** Maximum input size parse() accepts (DoS guard). 1 MiB. */
export const MAX_PARSE_SIZE = 1 << 20;

/**
 * Per-action metadata recorded under a canonical pin key.
 */
export interface Action {
  /**
   * GitHub instance that owns the dependency. Empty means the home host:
   * the tenant on a GHE.com data-residency instance, or github.com on
   * github.com. Producers set it only to github.com, for github.com-bound
   * pins on a GHE.com data-residency instance.
   */
  hostname?: string;
  /** Git ref the commit was resolved from (required in v0.0.2+). */
  ref?: string;
  /** Digest in algo-prefixed form, e.g. "sha1-abc123..." (required). */
  commit?: string;
  /** Host-specific numeric IDs; used to detect repo/owner transfers. */
  owner_id?: number;
  repo_id?: number;
  /** Direct nested dependencies as canonical pin keys (composite actions). */
  uses?: string[];
}

/**
 * Controls which lockfile schema versions a consumer accepts.
 * Servers set their own policy to control the rollout of new formats.
 */
export interface VersionPolicy {
  /** Oldest version the consumer can read. */
  readonly min: string;
  /** Newest version the consumer can read. */
  readonly max: string;
}

/** Policy accepting all versions this library can parse, oldest → latest. */
export function defaultPolicy(): VersionPolicy {
  return {
    min: SUPPORTED_LOCKFILE_VERSIONS[0],
    max: SUPPORTED_LOCKFILE_VERSIONS[SUPPORTED_LOCKFILE_VERSIONS.length - 1]!,
  };
}

/**
 * The parsed lockfile. `dependencies` maps each canonical pin key
 * (OWNER/REPO@REF) to resolved metadata, deduplicated across workflows.
 * `workflows` maps each repo-relative workflow path to its flat transitive
 * list of canonical pin keys.
 */
export interface Lockfile {
  /** Always LOCKFILE_VERSION after a successful parse. */
  readonly version: string;
  dependencies: Map<string, Action>;
  workflows: Map<string, string[]>;
}

/** Lockfile plus the retained YAML tree for 1-indexed position diagnostics. */
export interface ParsedLockfile extends Lockfile {
  /**
   * 1-indexed line/column of the value reached by following `path` as a
   * sequence of mapping keys from the lockfile root
   * (e.g. position("version") points at the version value). Zeroes when the
   * path cannot be resolved.
   */
  position(...path: string[]): { line: number; column: number };
  /** Like position(), but resolves the final segment's *key* node. */
  keyPosition(...path: string[]): { line: number; column: number };
}

// ── YAML document internals ──────────────────────────────────────────────────

interface Tree {
  readonly doc: Document;
  readonly lineStarts: number[];
  readonly root: Node | null;
}

function parseTree(contents: string): Tree {
  const lc = new LineCounter();
  const doc = parseDocument(contents, { lineCounter: lc, uniqueKeys: false });
  // With uniqueKeys disabled we own duplicate-key handling entirely: the
  // dependencies map gets a domain-specific positioned error (like the Go
  // reference), everything else a generic one during decode (also matching
  // yaml.v3's Decode behavior).
  const first = doc.errors[0];
  if (first !== undefined) {
    throw new LockfileParseError("LOCKFILE_YAML", first.message, {
      ...offsetPos(lc.lineStarts, Array.isArray(first.pos) ? (first.pos[0] ?? -1) : -1),
      cause: first,
    });
  }
  return { doc, lineStarts: lc.lineStarts, root: doc.contents };
}

/** 1-indexed line/column for a byte offset into the parsed document. */
function offsetPos(lineStarts: number[] | undefined, offset: number): { line: number; column: number } {
  if (offset < 0 || !lineStarts || lineStarts.length === 0) return { line: 0, column: 0 };
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: offset - lineStarts[lo]! + 1 };
}

function posOf(tree: Tree, node: unknown): { line: number; column: number } {
  const n = (node ?? null) as Node | Pair | null;
  const range = n !== null ? (("range" in n ? n.range : undefined) as unknown) : undefined;
  const start = Array.isArray(range) ? range[0] : -1;
  return offsetPos(tree.lineStarts, typeof start === "number" ? start : -1);
}

function mapOf(node: Node | null | undefined): YAMLMap | undefined {
  return isMap(node) ? node : undefined;
}

function entryOf(m: YAMLMap | undefined, key: string): Pair | undefined {
  if (!m) return undefined;
  // First match wins at this layer; duplicates are reported separately.
  for (const pair of m.items) {
    if (isScalar(pair.key) && String((pair.key as Scalar).value) === key) return pair;
  }
  return undefined;
}

/** Node's scalar text for messages; "" when not a scalar with a string-ish value. */
function scalarText(node: unknown): string {
  return isScalar(node) ? String((node as Scalar).value ?? "") : "";
}

function isNull(node: unknown): boolean {
  return isScalar(node) && (node as Scalar).value === null;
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
export function parse(contents: string, ...paths: string[]): ParsedLockfile {
  return parseWithPolicy(contents, defaultPolicy(), ...paths);
}

/** Like parse(), but enforces version bounds [policy.min, policy.max] inclusive. */
export function parseWithPolicy(contents: string, policy: VersionPolicy, ...paths: string[]): ParsedLockfile {
  if (typeof contents !== "string") {
    throw new LockfileParseError("LOCKFILE_YAML", "lockfile contents must be a string");
  }
  // Go compares byte length; only pay for the byte count when chars alone
  // leave enough headroom for multi-byte UTF-8 to cross the threshold.
  let bytes = contents.length;
  if (contents.length > MAX_PARSE_SIZE / 4) {
    bytes = new TextEncoder().encode(contents).length;
  }
  if (bytes > MAX_PARSE_SIZE) {
    throw new LockfileParseError("LOCKFILE_TOO_LARGE", `lockfile too large: ${bytes} bytes (max ${MAX_PARSE_SIZE})`);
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
  const f: Lockfile = { version, dependencies, workflows };

  if (version === "") {
    throw new LockfileParseError("LOCKFILE_MISSING_VERSION", "dependency lockfile version is required", {
      ...posOf(tree, root),
    });
  }

  checkVersionPolicy(tree, version, policy, root);
  validateKnownFieldsVersioned(tree, f, paths, version);
  validateWorkflowPaths(tree, f);

  if (version === "v0.0.1") migrateV001Actions(tree, f);
  if (version === "v0.0.1" || version === "v0.0.2") migrateLegacyHostnames(f);

  if (version === "v0.0.1") {
    positionedFail(tree, root, "dependencies", canonicalizeActionsV001(f));
    positionedFail(tree, root, "workflows", canonicalizeWorkflowDepsV001(f));
  } else {
    positionedFail(tree, root, "dependencies", canonicalizeActions(f));
    positionedFail(tree, root, "workflows", canonicalizeWorkflowDependencies(f));
  }

  const cycle = detectUsesCycle(f);
  if (cycle !== undefined) {
    throw new LockfileParseError("LOCKFILE_USES_CYCLE", `uses cycle detected at dependency "${cycle}"`, {
      ...keyPositionOf(tree, root, ["dependencies", cycle]),
    });
  }

  // Normalize to the latest version: the in-memory lockfile always
  // represents the current schema regardless of what was on disk.
  return {
    version: LOCKFILE_VERSION,
    dependencies: f.dependencies,
    workflows: f.workflows,
    position: (...path) => positionAlong(tree, root, path, false),
    keyPosition: (...path) => positionAlong(tree, root, path, true),
  };
}

/** Run a canonicalizer; on failure throw positioned at the offending source key. */
function positionedFail(
  tree: Tree,
  root: YAMLMap | undefined,
  section: "dependencies" | "workflows",
  failure: { section: "dependencies" | "workflows"; key: string; message: string } | undefined,
): void {
  if (failure !== undefined) {
    const pos = keyPositionOf(tree, root, [section, failure.key]);
    throw new LockfileParseError("LOCKFILE_INVALID_PIN", failure.message, pos);
  }
}

function keyPositionOf(tree: Tree, root: YAMLMap | undefined, path: [string, string]): { line: number; column: number } {
  const [section, key] = path;
  const sectionEntry = root ? entryOf(root, section) : undefined;
  const sectionMap = sectionEntry ? mapOf(sectionEntry.value as Node | null) : undefined;
  const pair = sectionMap ? entryOf(sectionMap, key) : undefined;
  return pair !== undefined ? posOf(tree, pair.key) : { line: 0, column: 0 };
}

function positionAlong(
  tree: Tree,
  root: YAMLMap | undefined,
  path: string[],
  wantKey: boolean,
): { line: number; column: number } {
  if (path.length === 0 || !root) return { line: 0, column: 0 };
  let map: YAMLMap | undefined = root;
  let pair: Pair | undefined;
  for (const seg of path) {
    pair = entryOf(map, seg);
    if (pair === undefined) return { line: 0, column: 0 };
    map = mapOf(pair.value as Node | null) ?? map;
  }
  if (pair === undefined) return { line: 0, column: 0 };
  return posOf(tree, wantKey ? pair.key : (pair.value as Node | null));
}

// ── Decode helpers ────────────────────────────────────────────────────────────

function decodeError(tree: Tree, node: unknown, into: string): LockfileParseError {
  return new LockfileParseError("LOCKFILE_YAML", `cannot unmarshal into ${into}`, posOf(tree, node));
}

function readVersion(tree: Tree, root: YAMLMap | undefined): string {
  const entry = root ? entryOf(root, "version") : undefined;
  const node = entry?.value as Node | null | undefined;
  if (!isScalar(node) || isNull(node)) return "";
  if (typeof (node as Scalar).value !== "string") throw decodeError(tree, node, "string");
  return (node as Scalar).value as string;
}

function readWorkflows(tree: Tree, root: YAMLMap | undefined): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const entry = root ? entryOf(root, "workflows") : undefined;
  if (!entry) return out;
  const map = mapOf(entry.value as Node | null);
  if (!map) {
    if (isNull(entry.value as Node | null)) return out;
    throw decodeError(tree, entry.value as Node | null, "map");
  }
  rejectDuplicateKeys(tree, map, "workflows");
  for (const pair of map.items) {
    if (!isScalar(pair.key) || typeof (pair.key as Scalar).value !== "string") {
      throw decodeError(tree, pair.key, "string");
    }
    const key = (pair.key as Scalar).value as string;
    const value = pair.value as Node | null;
    const pins: string[] = [];
    if (isSeq(value)) {
      for (const item of (value as YAMLSeq).items) {
        if (!isScalar(item) || typeof (item as Scalar).value !== "string") throw decodeError(tree, item, "string");
        pins.push((item as Scalar).value as string);
      }
    } else if (!isNull(value)) {
      throw decodeError(tree, value, "sequence");
    }
    if (!out.has(key)) out.set(key, pins);
  }
  return out;
}

function readDependencies(tree: Tree, root: YAMLMap | undefined): Map<string, Action> {
  const out = new Map<string, Action>();
  const entry = root ? entryOf(root, "dependencies") : undefined;
  if (!entry) return out;
  const map = mapOf(entry.value as Node | null);
  if (!map) {
    if (isNull(entry.value as Node | null)) return out;
    throw decodeError(tree, entry.value as Node | null, "map");
  }
  for (const pair of map.items) {
    if (!isScalar(pair.key) || typeof (pair.key as Scalar).value !== "string") {
      throw decodeError(tree, pair.key, "string");
    }
    const key = (pair.key as Scalar).value as string;
    const value = pair.value as Node | null;
    // Unknown fields (incl. v0.0.1 tag/branch) are dropped here, exactly as
    // Go's struct decode does; the version-scoped validator rejects them.
    const action: Action = {};
    if (isMap(value)) {
      for (const field of (value as YAMLMap).items) {
        if (!isScalar(field.key) || typeof (field.key as Scalar).value !== "string") {
          throw decodeError(tree, field.key, "string");
        }
        const name = (field.key as Scalar).value as string;
        const fv = field.value as Node | null;
        if (name === "uses") {
          const uses: string[] = [];
          if (isSeq(fv)) {
            for (const item of (fv as YAMLSeq).items) {
              if (!isScalar(item) || typeof (item as Scalar).value !== "string") throw decodeError(tree, item, "string");
              uses.push((item as Scalar).value as string);
            }
          } else if (!isNull(fv)) {
            throw decodeError(tree, fv, "sequence");
          }
          action.uses = uses;
        } else if (name === "owner_id" || name === "repo_id") {
          if (isScalar(fv) && typeof (fv as Scalar).value === "number") {
            const n = (fv as Scalar).value as number;
            if (!Number.isSafeInteger(n)) throw decodeError(tree, fv, "int");
            (action as Record<string, unknown>)[name] = n;
          } else {
            // yaml.v3 also accepts quoted digit strings into int64? no — !!str
            // into int errors. Keep parity: only plain numbers.
            if (!isNull(fv)) throw decodeError(tree, fv, "int");
          }
        } else if (name === "hostname" || name === "ref" || name === "commit") {
          if (isScalar(fv) && typeof (fv as Scalar).value === "string") {
            (action as Record<string, unknown>)[name] = (fv as Scalar).value as string;
          } else if (!isNull(fv)) {
            throw decodeError(tree, fv, "string");
          }
        }
        // ignore tag/branch and other unknowns; validation rejects them
      }
    } else if (!isNull(value)) {
      throw decodeError(tree, value, "action");
    }
    if (!out.has(key)) out.set(key, action);
  }
  return out;
}

// ── Duplicate keys ───────────────────────────────────────────────────────────

/** Any-scalar-text duplicate key check for maps decoded outside dependencies. */
function rejectDuplicateKeys(tree: Tree, map: YAMLMap | undefined, what: string): void {
  if (!map) return;
  const seen = new Set<string>();
  for (const pair of map.items) {
    if (!isScalar(pair.key)) continue;
    const value = String((pair.key as Scalar).value ?? "");
    if (seen.has(value)) {
      throw new LockfileParseError(
        "LOCKFILE_DUPLICATE_KEY",
        `mapping key "${value}" already defined in ${what}`,
        posOf(tree, pair.key),
      );
    }
    seen.add(value);
  }
}

/**
 * Domain-specific duplicate check for the dependencies map: only compares
 * real string scalar keys (aliases/non-scalars defer to the generic decode
 * error), positioned at the second occurrence.
 */
function rejectDuplicateDependencyKeys(tree: Tree, root: YAMLMap | undefined): void {
  const entry = root ? entryOf(root, "dependencies") : undefined;
  const deps = entry ? mapOf(entry.value as Node | null) : undefined;
  if (!deps) return;
  const seen = new Map<string, number>();
  for (const pair of deps.items) {
    const k = pair.key;
    if (!isScalar(k) || typeof (k as Scalar).value !== "string") continue;
    const value = (k as Scalar).value as string;
    const first = seen.get(value);
    if (first !== undefined) {
      throw new LockfileParseError(
        "LOCKFILE_DUPLICATE_KEY",
        `duplicate dependency key "${value}" in lockfile dependencies (first defined at line ${first})`,
        posOf(tree, k),
      );
    }
    seen.set(value, posOf(tree, k).line);
  }
}

// ── Version policy ────────────────────────────────────────────────────────────

const canonicalHostnameRe = /^(github\.com|[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com)$/;
const schemaVersionRe = /^v?(\d+)\.(\d+)\.(\d+)$/;

function isKnownVersion(v: string): boolean {
  return (SUPPORTED_LOCKFILE_VERSIONS as readonly string[]).includes(v);
}

/** True when `actual` is well-formed and strictly greater than `supported`. */
function isFutureVersion(actual: string, supported: string): boolean {
  const a = parseSchemaVersion(actual);
  if (!a) return false;
  const s = parseSchemaVersion(supported);
  if (!s) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== s[i]) return a[i]! > s[i]!;
  }
  return false;
}

function parseSchemaVersion(v: string): [number, number, number] | undefined {
  const m = schemaVersionRe.exec(v);
  if (!m) return undefined;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function versionLessThan(a: string, b: string): boolean {
  return isFutureVersion(b, a);
}

function checkVersionPolicy(tree: Tree, version: string, policy: VersionPolicy, root: YAMLMap | undefined): void {
  void tree;
  void root;
  if (!isKnownVersion(version)) {
    if (isFutureVersion(version, policy.max)) {
      throw new LockfileParseError(
        "LOCKFILE_FUTURE_VERSION",
        `lockfile version ${version} is newer than this binary supports (${policy.max}); ` +
          `upgrade the tool that reads this lockfile to a build that supports ${version}`,
      );
    }
    throw new LockfileParseError("LOCKFILE_UNKNOWN_VERSION", `unsupported dependency lockfile version "${version}"`);
  }
  if (versionLessThan(version, policy.min)) {
    throw new LockfileParseError(
      "LOCKFILE_UNSUPPORTED_VERSION",
      `lockfile version ${version} is older than this consumer supports (minimum ${policy.min}); ` +
        `regenerate the lockfile with a newer CLI`,
    );
  }
  if (versionLessThan(policy.max, version)) {
    throw new LockfileParseError(
      "LOCKFILE_FUTURE_VERSION",
      `lockfile version ${version} is newer than this consumer supports (maximum ${policy.max}); ` +
        `upgrade the tool that reads this lockfile`,
    );
  }
}

// ── Structural validation ─────────────────────────────────────────────────────

const allowedFileKeys = new Set(["version", "workflows", "dependencies"]);
const allowedActionKeysV001 = new Set(["tag", "branch", "commit", "owner_id", "repo_id", "uses"]);
const allowedActionKeysV002 = new Set(["ref", "commit", "owner_id", "repo_id", "uses"]);
const allowedActionKeysV003 = new Set(["hostname", "ref", "commit", "owner_id", "repo_id", "uses"]);
const requiredActionKeysV001 = ["commit", "owner_id", "repo_id"] as const;
const requiredActionKeysV002 = ["ref", "commit", "owner_id", "repo_id"] as const;
const nonEmptyStringKeys = new Set(["hostname", "ref", "commit"]);
const positiveIntKeys = new Set(["owner_id", "repo_id"]);

function scopedDuplicateFields(tree: Tree, actionMap: YAMLMap, dep: string): void {
  void tree;
  void dep;
  rejectDuplicateKeys(tree, actionMap, `action for dependency "${dep}"`);
}

function validateKnownFieldsVersioned(tree: Tree, f: Lockfile, paths: string[], version: string): void {
  const root = mapOf(tree.root);
  if (!root) return;
  for (const pair of root.items) {
    const value = scalarText(pair.key);
    if (!allowedFileKeys.has(value)) {
      throw new LockfileParseError(
        "LOCKFILE_UNKNOWN_FILE_FIELD",
        `unknown lockfile field "${value}"`,
        posOf(tree, pair.key),
      );
    }
  }
  const depsEntry = entryOf(root, "dependencies");
  const deps = depsEntry ? mapOf(depsEntry.value as Node | null) : undefined;
  if (!deps) return;

  const allowed = version === "v0.0.1" ? allowedActionKeysV001 : version === "v0.0.2" ? allowedActionKeysV002 : allowedActionKeysV003;
  const required = version === "v0.0.1" ? requiredActionKeysV001 : requiredActionKeysV002;
  const inScope = scopedDependencyPins(f, paths, version);

  for (const pair of deps.items) {
    const pinKey = scalarText(pair.key);
    if (inScope !== undefined && !inScope.has(canonicalPinForVersion(pinKey, version))) continue;

    const actionMap = mapOf(pair.value as Node | null);
    if (!actionMap) {
      throw new LockfileParseError(
        "LOCKFILE_NOT_A_MAPPING",
        `action metadata for dependency "${pinKey}" must be a mapping`,
        posOf(tree, pair.value as Node | null),
      );
    }
    scopedDuplicateFields(tree, actionMap, pinKey);

    const present = new Set<string>();
    for (const field of actionMap.items) {
      const name = scalarText(field.key);
      if (!allowed.has(name)) {
        throw new LockfileParseError(
          "LOCKFILE_UNKNOWN_ACTION_FIELD",
          `unknown action field "${name}" for dependency "${pinKey}"`,
          posOf(tree, field.key),
        );
      }
      present.add(name);
    }
    for (const req of required) {
      if (!present.has(req)) {
        throw new LockfileParseError(
          "LOCKFILE_MISSING_ACTION_FIELD",
          `missing required action field "${req}" for dependency "${pinKey}"`,
          posOf(tree, pair.key),
        );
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
function scopedDependencyPins(f: Lockfile, paths: string[], version: string): Set<string> | undefined {
  if (paths.length === 0) return undefined;

  const actionsByPin = new Map<string, Action[]>();
  for (const [key, action] of f.dependencies) {
    const pin = canonicalPinForVersion(key, version);
    const list = actionsByPin.get(pin) ?? [];
    list.push(action);
    actionsByPin.set(pin, list);
  }

  const inScope = new Set<string>();
  const pending: string[] = [];
  for (const path of paths) {
    for (const pin of f.workflows.get(path) ?? []) pending.push(canonicalPinForVersion(pin, version));
  }

  while (pending.length > 0) {
    const pin = pending.pop()!;
    if (inScope.has(pin)) continue;
    inScope.add(pin);
    for (const action of actionsByPin.get(pin) ?? []) {
      for (const used of action.uses ?? []) pending.push(canonicalPinForVersion(used, version));
    }
  }
  return inScope;
}

function canonicalPinForVersion(value: string, version: string): string {
  const pin = version === "v0.0.1" ? parsePinV001(value) : parsePin(value);
  return pin !== undefined ? pinString(pin) : value;
}

function rejectZeroValues(tree: Tree, actionMap: YAMLMap, dep: string): void {
  for (const field of actionMap.items) {
    const name = scalarText(field.key);
    const val = field.value as Node | null;

    if (name === "hostname" && (!isScalar(val) || typeof (val as Scalar).value !== "string")) {
      throw new LockfileParseError(
        "LOCKFILE_INVALID_FIELD_VALUE",
        `action field "hostname" must be a string for dependency "${dep}"`,
        posOf(tree, val),
      );
    }

    if (nonEmptyStringKeys.has(name) && scalarText(val) === "" && !isNull(val)) {
      if (name === "hostname" && isNull(val)) continue;
      throw new LockfileParseError(
        "LOCKFILE_EMPTY_FIELD",
        `action field "${name}" must not be empty for dependency "${dep}"`,
        posOf(tree, val),
      );
    }
    if ((name === "hostname" || name === "ref" || name === "commit") && isNull(val)) {
      // null values decode to absent/zero Go values; the required check (via
      // presence) already ran, so treat null non-required fields as absent.
      continue;
    }

    if (name === "hostname" && !canonicalHostnameRe.test(scalarText(val))) {
      throw new LockfileParseError(
        "LOCKFILE_INVALID_FIELD_VALUE",
        `action field "hostname" must be "github.com" or a lowercase canonical GHE tenant hostname for dependency "${dep}", got "${scalarText(val)}"`,
        posOf(tree, val),
      );
    }

    if (name === "commit" && !isNull(val)) {
      const value = scalarText(val);
      if (value !== "" && !isValidAlgoHex(value)) {
        throw new LockfileParseError(
          "LOCKFILE_INVALID_FIELD_VALUE",
          `action field "commit" must be an algo-hex digest (e.g. "sha1-abc...") for dependency "${dep}", got "${value}"`,
          posOf(tree, val),
        );
      }
    }

    if (positiveIntKeys.has(name)) {
      const n = isScalar(val) ? Number((val as Scalar).value) : NaN;
      if (!Number.isSafeInteger(n) || n <= 0) {
        throw new LockfileParseError(
          "LOCKFILE_INVALID_FIELD_VALUE",
          `action field "${name}" must be a positive integer for dependency "${dep}"`,
          posOf(tree, val),
        );
      }
    }
  }
}

function rejectKeyRefMismatch(tree: Tree, actionMap: YAMLMap, pinKeyRaw: string): void {
  const pin = parsePin(pinKeyRaw);
  if (!pin) return;
  for (const field of actionMap.items) {
    if (scalarText(field.key) !== "ref") continue;
    const value = scalarText(field.value as Node | null);
    if (value !== "" && value !== pin.ref) {
      // When the pin key ref is a full SHA, the body ref is the discovered
      // symbolic ref (tag/branch) — mismatch is expected.
      if (isFullSha(pin.ref)) continue;
      throw new LockfileParseError(
        "LOCKFILE_KEY_REF_MISMATCH",
        `action body ref "${value}" does not match pin key ref "${pin.ref}" for dependency "${pinKeyRaw}"`,
        posOf(tree, field.value as Node | null),
      );
    }
  }
}

function rejectFullShaCommitMismatch(tree: Tree, actionMap: YAMLMap, pinKeyRaw: string): void {
  const pin = parsePin(pinKeyRaw);
  if (!pin || !isFullSha(pin.ref)) return;
  for (const field of actionMap.items) {
    if (scalarText(field.key) !== "commit") continue;
    const value = scalarText(field.value as Node | null);
    if (value === "") return;
    const dashIdx = value.indexOf("-");
    if (dashIdx <= 0 || dashIdx === value.length - 1) return; // malformed; digest check reports
    const commitHex = value.slice(dashIdx + 1).toLowerCase();
    if (pin.ref.toLowerCase() !== commitHex) {
      throw new LockfileParseError(
        "LOCKFILE_COMMIT_SHA_MISMATCH",
        `pin key ref is a full SHA (${shortSha(pin.ref)}) but commit digest "${value}" does not match for dependency "${pinKeyRaw}"`,
        posOf(tree, field.value as Node | null),
      );
    }
  }
}

function validateWorkflowPaths(tree: Tree, f: Lockfile): void {
  const root = mapOf(tree.root);
  const workflowsEntry = root ? entryOf(root, "workflows") : undefined;
  const workflowsNode = workflowsEntry ? mapOf(workflowsEntry.value as Node | null) : undefined;
  for (const key of f.workflows.keys()) {
    const err = checkWorkflowPathKey(key);
    if (err !== undefined) {
      const pair = workflowsNode ? entryOf(workflowsNode, key) : undefined;
      throw new LockfileParseError("LOCKFILE_INVALID_WORKFLOW_PATH", err, posOf(tree, pair?.key));
    }
  }
}

function checkWorkflowPathKey(p: string): string | undefined {
  if (p === "") return "workflow path key must not be empty";
  if (p.startsWith("/")) return `workflow path key must be repo-relative, not absolute: "${p}"`;
  for (const c of p) {
    const code = c.codePointAt(0)!;
    if (code <= 0x1f || code === 0x7f) return `workflow path key contains control characters: "${p}"`;
    if (c === "\\" || c === ":") return `workflow path key contains invalid character "${c}": "${p}"`;
  }
  for (const seg of p.split("/")) {
    if (seg === "..") return `workflow path key contains path traversal: "${p}"`;
  }
  return undefined;
}

// ── Canonicalization & legacy migration ───────────────────────────────────────

function equalAction(a: Action, b: Action): boolean {
  if (a.hostname !== b.hostname || a.ref !== b.ref || a.commit !== b.commit || a.owner_id !== b.owner_id || a.repo_id !== b.repo_id) {
    return false;
  }
  const au = a.uses ?? [];
  const bu = b.uses ?? [];
  if (au.length !== bu.length) return false;
  for (let i = 0; i < au.length; i++) if (au[i] !== bu[i]) return false;
  return true;
}

function canonicalizeActions(f: Lockfile): { section: "dependencies"; key: string; message: string } | undefined {
  if (f.dependencies.size === 0) return undefined;
  const out = new Map<string, Action>();
  for (const [key, action] of f.dependencies) {
    const pin = parsePin(key);
    if (!pin) {
      return { section: "dependencies", key, message: `dependency key "${key}" is not a valid pin (expected OWNER/REPO@REF)` };
    }
    const canonical = pinString(pin);
    if ((action.uses ?? []).length > 0) {
      const canonUses: string[] = [];
      for (const u of action.uses!) {
        const uPin = parsePin(u);
        if (!uPin) {
          return {
            section: "dependencies",
            key,
            message: `uses entry "${u}" in dependency "${key}" is not a valid pin (expected OWNER/REPO@REF)`,
          };
        }
        canonUses.push(pinString(uPin));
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

function canonicalizeWorkflowDependencies(
  f: Lockfile,
): { section: "workflows"; key: string; message: string } | undefined {
  for (const [path, deps] of f.workflows) {
    if (deps.length === 0) continue;
    const canonicalized: string[] = [];
    for (const dep of deps) {
      const pin = parsePin(dep);
      if (!pin) {
        return {
          section: "workflows",
          key: path,
          message: `workflow "${path}" dependency "${dep}" is not a valid pin (expected OWNER/REPO@REF)`,
        };
      }
      canonicalized.push(pinString(pin));
    }
    f.workflows.set(path, canonicalized);
  }
  return undefined;
}

function canonicalizeActionsV001(f: Lockfile): { section: "dependencies"; key: string; message: string } | undefined {
  if (f.dependencies.size === 0) return undefined;
  const out = new Map<string, Action>();
  for (const [key, action] of f.dependencies) {
    const pin = parsePinV001(key);
    if (!pin) return { section: "dependencies", key, message: `dependency key "${key}" is not a valid v0.0.1 pin` };
    const canonical = pinString(pin);
    if ((action.uses ?? []).length > 0) {
      const canonUses: string[] = [];
      for (const u of action.uses!) {
        const uPin = parsePinV001(u);
        if (!uPin) {
          return {
            section: "dependencies",
            key,
            message: `uses entry "${u}" in dependency "${key}" is not a valid v0.0.1 pin`,
          };
        }
        canonUses.push(pinString(uPin));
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

function canonicalizeWorkflowDepsV001(
  f: Lockfile,
): { section: "workflows"; key: string; message: string } | undefined {
  for (const [path, deps] of f.workflows) {
    if (deps.length === 0) continue;
    const canonicalized: string[] = [];
    for (const dep of deps) {
      const pin = parsePinV001(dep);
      if (!pin) return { section: "workflows", key: path, message: `workflow "${path}" dependency "${dep}" is not a valid v0.0.1 pin` };
      canonicalized.push(pinString(pin));
    }
    f.workflows.set(path, canonicalized);
  }
  return undefined;
}

function migrateLegacyHostnames(f: Lockfile): void {
  for (const [key, action] of f.dependencies) {
    action.hostname = "github.com";
    f.dependencies.set(key, action);
  }
}

/** Populate Action.ref from v0.0.1 tag/branch fields. */
function migrateV001Actions(tree: Tree, f: Lockfile): void {
  const root = mapOf(tree.root);
  if (!root) return;
  const depsEntry = entryOf(root, "dependencies");
  const deps = depsEntry ? mapOf(depsEntry.value as Node | null) : undefined;
  if (!deps) return;
  for (const pair of deps.items) {
    const pinKey = scalarText(pair.key);
    const actionNode = mapOf(pair.value as Node | null);
    if (!actionNode) continue;

    let tag = "";
    let branch = "";
    for (const field of actionNode.items) {
      const name = scalarText(field.key);
      if (name === "tag") tag = scalarText(field.value as Node | null);
      if (name === "branch") branch = scalarText(field.value as Node | null);
    }

    let ref = bestRef(tag, branch);
    if (ref === "") {
      const pin = parsePinV001(pinKey);
      ref = pin !== undefined ? pin.ref : "";
    }

    const a = f.dependencies.get(pinKey);
    if (a !== undefined && a.ref === undefined) {
      a.ref = ref === "" ? undefined : ref;
    }
  }
}

/** Three-colour DFS cycle detection over the action uses graph. */
function detectUsesCycle(f: Lockfile): string | undefined {
  const grey = 1;
  const black = 2;
  const color = new Map<string, number>();

  let cycleKey: string | undefined;
  const visit = (key: string): boolean => {
    if (color.get(key) === grey) {
      cycleKey = key;
      return true;
    }
    if (color.get(key) === black) return false;
    color.set(key, grey);
    const action = f.dependencies.get(key);
    if (action !== undefined) {
      for (const dep of action.uses ?? []) {
        if (visit(dep)) {
          if (cycleKey === undefined) cycleKey = key;
          return true;
        }
      }
    }
    color.set(key, black);
    return false;
  };

  for (const key of f.dependencies.keys()) {
    if (visit(key)) return cycleKey;
  }
  return undefined;
}
