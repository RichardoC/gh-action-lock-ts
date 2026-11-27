# API design research: `gh-action-lock-ts`

Survey of four comparable libraries to inform the public API and internal design of a zero/minimal-dependency TypeScript library that reads, verifies, and writes `.github/workflows/actions.lock`.

All findings below were read directly from source on GitHub (main branches) via curl.

---

## 1. `github/actions-lockfile` — `go/pkg/lockfile` (Go) — the primary model

Files read (main): `doc.go`, `lockfile.go`, `compat.go`, `version.go`, `pin.go`, `uses.go`, `schema.go`, `nwo.go`, `ref.go`, `action_meta.go`, plus README compatibility section.

### Public surface (precise)

**Top-level constants** (all exported):
- `Version = "v0.0.3"` — schema version this build emits/normalizes to
- `Path = ".github/workflows/actions.lock"`
- `CLIName = "gh actions-lock"`
- `MaxParseSize = 1 << 20` (1 MiB input cap, DoS guard); `MaxActionMetaSize` (1 MiB) for action.yml parsing

**Parse API:**
```go
func Parse(contents []byte, paths ...string) (File, error)
func ParseWithPolicy(contents []byte, policy VersionPolicy, paths ...string) (File, error)
func DefaultPolicy() VersionPolicy
```
Key design points:
- **Bytes in, value out.** No fs, no network anywhere in the package. Content is `[]byte`; the caller owns I/O. `paths...` is an *optional scoping list of workflow paths* to limit required-field validation to workflows you care about (all entries are still parsed and returned).
- `File` retains the internal YAML node tree (`node *yaml.Node`, unexported) so callers can get positions after parse.

**Types:**
```go
type VersionPolicy struct { Min, Max string }  // inclusive bounds on schema version
type File struct {
    Version      string               // normalizing: always == Version after parse
    Dependencies map[string]Action    // canonical pin key OWNER/REPO@REF -> metadata
    Workflows    map[string][]string  // workflow path -> flat transitive pin keys
    node *yaml.Node                   // unexported; powers Position/KeyPosition
}
type Action struct {
    Hostname      string   // empty = "home host" (github.com or tenant GHE.com)
    Ref, Commit   string   // Commit is algo-prefixed digest e.g. "sha1-abc..."
    OwnerID, RepoID int64 // numeric IDs detect repo transfers (name changes, IDs don't)
    Uses          []string// direct nested deps pin keys (composite action DAG)
}
```
**Methods on File:**
- `File.Position(path ...string) (line, col int, ok bool)` — 1-indexed position of a value via mapping-key path
- `File.KeyPosition(path ...string) (line, col int, ok bool)` — position of the last key segment
- `File.LookupWorkflow(workflowKey string) ([]string, bool)` — preferred accessor (nil-safe)

**Sentinel errors:**
```go
var ErrFutureVersion     // lockfile version newer than binary supports
var ErrUnsupportedVersion// older than policy.Min (in compat.go)
```

**Error taxonomy:**
```go
type ParseError struct { Msg string; Line, Column int; err error }
func (e *ParseError) Error() string
func (e *ParseError) Unwrap() error   // unwraps to sentinel (ErrFutureVersion etc.)
```
Messages are human-actionable: e.g. "lockfile version %s is newer than this binary supports (%s); upgrade the tool...". Everything else is a plain `*ParseError` with position when resolvable. YAML library errors are translated into `ParseError` with line/column extracted by regex from the underlying error (`newYAMLParseError`) — a wart worth avoiding in TS (we can use a YAML parser that reports positions natively).

**Domain helpers (all exported, all pure):**
- `ParsePin(s) (Pin, bool)`; `Pin{Owner,Repo,Ref}` with `Canonical()` (lowercased), `String()`, `IndexKey()`; `IndexKey(owner,repo,ref)`; `IsFullSha`, `ShortSHA` (short prefix for abbreviations)
- `ParseActionRef(uses string) *ActionRef` (nil for non-repo uses); `ParseReusableWorkflowRef`; `IsLocalReusableWorkflow`; neither does I/O
- `SplitNWO`, `SplitRef`, `BestRef(tag, branch)` (prefer tag over branch)
- `ParseSemVer`, `SemVer` with `MajorTag/MinorTag/Greater/IsStable/IsFull/IsMutable/Narrows/UpgradeOver` — SemVer-aware compatibility checks for refs
- `Schema() string` and `SchemaForVersion(version) (string, bool)` — embedded JSON schemas per version
- `ParseActionMeta(content) (corlib-yaml)` — parses action.yml, rejects YAML anchors

**Validation done at parse time:** size cap, duplicate dependency keys (domain-specific positioned error before generic decode error), required action fields (`ref`, `commit`, `owner_id`, `repo_id`), unknown top-level/action-key rejection, nonzero-value checks, pin-key-vs-entry consistency, uses-cycle detection (three-colour DFS so consumers always get a DAG), canonical hostname pattern (`github.com` / `*.ghe.com`), workflow path-key validation. **Explicitly NOT done at parse: pin integrity verification or existence on GitHub** — "those checks belong to the caller." Files parsed under a `VersionPolicy` are normalized to `Version` regardless of on-disk version.

### Pure-vs-I/O separation
Package is fully pure: `Parse(contents []byte)` is the only entry; no interfaces for fs/network exist because they aren't needed. Versioning artifacts (supportedVersions list) are plain data.

### Policy injection
`VersionPolicy{Min,Max}` value struct, `DefaultPolicy()` computed from the supported-versions list; `Parse` = `parseInternal(contents, nil, ...)`, `ParseWithPolicy` = same with `&policy`. Clean dual-entry pattern: the unpolicied function just delegates with `nil`.

### Stability statement (README "Compatibility and stability")
- Exported surface (not experimental) intended **stable across minor versions**.
- Schema versioned independently (currently v0.0.3); schema additions ship in minor bumps; breaking schema changes require a new `$id` and a bumped `version` const.

---

## 2. `dependabot/dependabot-core` — `github_actions/lib/dependabot/github_actions/lockfile` (Ruby, Sorbet-typed)

Files read: `reader.rb`, `errors.rb`, `version_gate.rb`, `env.rb`, `cli_engine.rb`.

### Public surface

**`Reader`** — pure in-memory model of an existing lockfile; **never writes** ("lockfile generation belongs to the gh-actions-lock engine"). Constructor: `initialize(content: String)`.
- `self.from_files(files: [DependencyFile]) -> Reader?` — factory that locates `.github/workflows/actions.lock` in Dependabot's file list; returns nil for absent/empty (repo on "legacy path").
- `version -> String`
- `onboarded?(path) -> bool` — onboarding decided per workflow path, never repo-wide
- `pins_action?(path, action_ref) -> bool`
- `pinned_hostname(action_ref, home:) -> String?` — resolves the `hostname` semantic (omitted = `home` in v0.0.3, github.com in older schemas)
- `validate_dependency_entries! -> void` — **deferred** validation, deliberately not in the constructor: "so a malformed lock covering only untouched workflows never blocks a legacy regex update." Checks `REQUIRED_DEPENDENCY_KEYS = [ref, commit, owner_id, repo_id]` and `ALGO_PREFIXES = [sha1-, sha256-]`.
- private: `parse` uses `YAML.safe_load`; collapse non-hash `workflows`/`dependencies` sections to `{}` (tolerant).

**Errors** (`errors.rb`) — three typed subclasses of Dependabot-root errors, so outer machinery routes them by class:
- `UnsupportedLockfileVersion < Dependabot::DependencyFileNotParseable` — carries `found, supported`
- `UnresolvableDependency < Dependabot::DependencyFileNotResolvable` — carries `dependency, detail`
- `EngineError < Dependabot::DependabotError` — wraps failures of the external `gh actions-lock` CLI

**`VersionGate`** — `VersionGate.assert_supported!(found)` / `compatible?(found)`; keeps the semver-gate decision in a standalone module (one responsibility).

**`Env`** — `Env.build(credentials, hostname = GITHUB_COM)` → resolves credential/hostname; I/O-adjacent config resolution isolated from parsing.

**`CliEngine`** — the impure half. Wraps the **external `gh actions-lock` binary** (shell-out), discovered via `self.binary_path`, with:
- `relock(...)` — writes a temp repo clone, runs the engine, parses JSON findings
- `in_repo(workflow_files, lockfile, &blk)` — temp-dir seam
- findings decoding: `raise_on_findings`, `raise_lockfile_unrecognized(findings)`, `onboarding_skips`, `lock_contradicts?(reader, finding)` — i.e. the typed-JSON protocol of the engine is decoded into Reader questions (mirror of the pure model) so contradiction checks reuse `Reader.pins_action?`

### Pattern summary
- Clean split: `Reader`/`VersionGate`/`Env` pure-ish; `CliEngine` sole owner of subprocess/tempdir/lock-file mutation.
- Errors are taxonomy-first: `NotParseable` vs `NotResolvable` mirrors recoverable (regenerate lockfile) vs fatal (action vanished).
- Tolerant reads (missing lockfile → nil; per-path onboarding) — dependabot must never crash on partial state.

---

## 3. `actions/languageservices` — `@actions/workflow-parser` (TypeScript)

Files read: `src/index.ts`, `src/workflows/workflow-parser.ts`, `src/templates/trace-writer.ts`, `src/templates/template-parse-result.ts`, `src/templates/template-context.ts`, README.

### Public surface (`src/index.ts`, whole file):
```ts
export {convertWorkflowTemplate} from "./model/convert.js";
export {WorkflowTemplate} from "./model/workflow-template.js";
export * from "./templates/tokens/type-guards.js";
export {NoOperationTraceWriter, TraceWriter} from "./templates/trace-writer.js";
export {TemplateParseResult} from "./templates/template-parse-result.js";
export {parseWorkflow, ParseWorkflowResult} from "./workflows/workflow-parser.js";
```

### The core function
```ts
export function parseWorkflow(entryFile: File, trace: TraceWriter): TemplateParseResult;
export function parseWorkflow(entryFile: File, context: TemplateContext): TemplateParseResult;
export function parseWorkflow(entryFile: File, contextOrTrace: TraceWriter | TemplateContext): TemplateParseResult
```
- `File = { name: string; content: string }` — **in-memory content object; no fs/network anywhere in the library.** The "name" is an opaque file id for position reporting.
- Overload lets naive callers pass a `TraceWriter`; advanced callers inject a pre-built `TemplateContext` (own errors sink, own schema).
- Order-sensitive early return: if the YAML reader reports errors, those are pushed to `context.error(...)` and the function returns `{context, value: undefined}` without running schema validation — "template errors could be misleading."

### Error collection (collect, don't throw — mostly)
- `TraceWriter` interface: `error/info/verbose(message: string): void`; `NoOperationTraceWriter` implements all as no-ops → **DI seam for diagnostics with a zero-dep default**.
- `TemplateParseResult = { context: TemplateContext; value: TemplateToken | undefined }` — parse never throws on content errors; results carry `context.errors`.
- `TemplateValidationErrors` accumulates `TemplateValidationError[]` with a `maxErrors` cap and a (legacy) `throw()` over-a-copy convenience.
- `TemplateContext.error(...)` overloads keyed on token-or-fileId + string-or-Error; internally appends and mirrors to `trace.error(e.message)`.

### Stability
README: schema/behavior must stay in lockstep with other implementations of the Actions parser across languages, so **they can't accept contributions that significantly modify schema or behavior** — behavior-stable by spec, no semver statement. Note: despite its shape being a good model, the package is NOT zero-dep — it ships 3 runtime deps (`@actions/expressions`, `@actions/cronstrue`, `yaml` ^2) and `engines: node >=20`. If we want strict zero runtime deps we must vendor or hand-roll the small pieces we need (primarily YAML with position info) — see note in section 6 of the recommendations.

### Patterns to steal
- Error sink + tracer interfaces with a no-op default = testable logging with zero deps.
- `{context, value | undefined}` result objects beat exceptions for multi-error content.
- Overloaded simple/advanced entry points.

---

## 4. `ericcornelissen/ghasum` — now `chains-project/ghasum` (Go)

Files read: `README.md`, `cmd/ghasum/verify.go`, `internal/ghasum/{atoms,errors,operations,types,tree}.go`.

### Shape
CLI with `init / update / verify / list` subcommands (cmd layer) → thin `internal/ghasum` **operations layer** is the whole "library":

```go
type Config struct {
    Path string       // ghasum file location
    Repo string       // working tree
    Offline bool      // cache-only mode (applies to verification)
    Transitive bool   // include transitive deps in checksums
    /* + Cache, ... custom embed dàngelo odds */
}
func Initialize(cfg *Config) error
func Update(cfg *Config, force bool) (UpdateReport, error)   // Added/Kept/Overridden/Removed/Updated counts
func Verify(cfg *Config) (VerifyReport, error)               // Problems []Problem; Total int
func List(cfg *Config) (string, error)
```
- `Verify` returns a **report, not an error**, for check failures: `VerifyReport{Problems []Problem (string), Total int}`. Problems are plain strings; the error return is reserved for operational failures. Verify-result vs crash taxonomy.
- Errors: one exported sentinel per operational condition (`ErrNotInitialized`, `ErrSumfileDecode`, `ErrSumfileRead`, `ErrSumfileWrite`, ...), always `errors.Join(Sentinel, wrappedCause)` — sentinel codes + wrapped causes, checkable with `errors.Is`.

### I/O boundaries
- **cmd layer (unexported main) does all fs + argv + flag parsing**; it resolves target dir, stats paths, parses `workflow_path:job` targets, and only then calls operations with a `Config`.
- `internal/` packages cut by domain: `sumfile` (format encode/decode, `ErrHeaders/ErrVersion`...), `checksum` (algorithms, `BestAlgo` chosen at use site — hashing strategy injected as a function argument `compute(cfg, actions, checksum.BestAlgo)`), `github` (clone transport), `gha` (actions parsing), `cache` (freshness/eviction), `action` (generated local Action). **Each I/O concern is its own package; operations compose them.**
- **CLI transport seam**: `github.Clone` inside `internal/github` — a hardcoded package of the network boundary; plus offline cache substituting for the network (`Offline` flag), which gives testability by config rather than interface injection.
- `Config` is the *unit* of injection (path, repo, cache, offline, transitive) — operations take struct config, not long argument lists.

---

## Recommendations for `gh-action-lock-ts`

1. **Bite-sized pure core; bytes in, bytes out.** Follow actions-lockfile/parser: the parse layer should be `parseLockfile(content: string | Uint8Array, opts?) -> Lockfile` with **no fs/network/clock inside `src/` core modules**. Parsing reads bytes or a `{name, content}` file object; serialization (`stringifyLockfile`) produces the string. Callers (bin/extension adapters) do fs. This is what makes the library usable from both Node and a VS Code extension and keeps tests instant.

2. **Module layout — domain-cut folders, mirror-package layout of actions-lockfile:**
   - `src/index.ts` — public re-exports only
   - `src/lockfile/` — `parse.ts` (Parse/PparseWithPolicy), `types.ts` (Lockfile, ActionEntry, VersionPolicy), `errors.ts` (LockfileParseError + sentinels), `validate.ts` (structural checks), `canonicalize.ts`, `cycle.ts` (uses-DAG cycle detection)
   - `src/refs/` — `pin.ts` (Pin, parsePin, indexKey, isFullSha, shortSha, canonicalize), `uses.ts` (parseActionRef, parseReusableWorkflowRef, isLocalReusableWorkflow), `semver.ts` (parseSemVer + comparison helpers), `nwo.ts`, `ref.ts`
   - `src/schema/` — `versions.ts` (supportedVersions const, defaultPolicy()), embedded JSON Schemas per version, `schemaForVersion()`
   - `src/github/` — transport *port* only: `types.ts` defines `interface GitHubClient { resolveRef(...): Promise<RefResolution>; getActionMeta(...): Promise<ActionMeta> }`; `default-github-client.ts` uses injected `fetch` (or is opt-in/advisory so runtime deps stay zero)
   - Verify orchestration lives in `src/verify.ts`, consuming lockfile model + injected client.

3. **DI seams as thin interfaces with no-op/plain defaults:**
   - Transport: `interface GitHubClient` + option `deps?: { fetchGitHub: GitHubClient }`. Since we're zero-runtime-dep, the default can use global `fetch` (Node 18+/browser) with a documented contract; **the contract type must be exported** so users write fakes without importing our impl.
   - Clock/timeouts: `interface Clock { now(): Promise<Date> | Date }` only if verification ever needs "now" (e.g., future dates, caching). Default `systemClock`; fakes make reproducible tests. Only introduce hereby what actually uses it (avoid speculative DI).
   - Logger: a `TraceWriter`-style `{ error/info/verbose(msg): void }` with a `noTrace` default — directly borrowed from `@actions/workflow-parser`.
   - Push all options through a single **`Config`/options struct** (ghasum pattern) instead of long function arg lists; new capabilities get defaults so call sites keep compiling across releases (free-benefit versioning via defaults).

4. **Error taxonomy: typed classes with machine-readable codes + positions.**
   - Model on actions-lockfile `ParseError{msg, line, column, cause}` but **non-optional `code`**: `class LockfileParseError extends Error { code: LockfileErrorCode; line?: number; column?: number; cause?: unknown }`.
   - Distinguish — dependabot lesson — `NotParseable` (broken format → caller should regenerate) from `NotResolvable` (an entry cannot be verified on GitHub → caller should fix the pin) from `UnsupportedVersion`/`FutureVersion` (version gates).
   - Follow ghasum: reserve thrown errors for operational failures; **verification-mismatch results are report values, not exceptions** — collect every mismatched pin, unpinned `uses:` ref, hash mismatch, owner_id/repo_id transfer, etc.. Exported sentinels/`isXxx` type guards make branching trivial for both CLI and IDE consumers.
   - Take a lesson from `newYAMLParseError` (regex-scraping YAML error positions): pick our bundled YAML parser carefully — position-carrying errors must come out of the parser natively, not be reverse-engineered from messages. If position information is not available from the YAML lib, either vendor the parser or accept errors without position, never regex out of text.

5. **VersionPolicy exactly as the Go package does it:** `{ min: "v0.0.1"; max: "v0.0.3" }` value type, `defaultVersionPolicy()` exporting `parseLockfileWithPolicy(content, policy, opts?)` as the gated twin of `parseLockfile`. Unknown → future gate (Error `FutureVersion` suggesting the user upgrade); known-but-too-old → `UnsupportedVersion` ("regenerate with a newer CLI"). Central `SUPPORTED_LOCKFILE_VERSIONS: readonly string[]`, module-level `LOCKFILE_VERSION = last`, `LOCKFILE_PATH` and `PRODUCER_NAME` ("gh actions-lock") constants exported. Parse normalizes `version` in the result to `LOCKFILE_VERSION` for forward-compat reads.

6. **Error collection as first-class for multi-condition output.** For verification, prefer a `verify(lockfiles, opts) -> VerificationReport { problems: Problem[]; total: number }` report object (ghasum/model-parser) where `Problem` carries `{path/pinKey, code, message, line?, column?}` — never throw on the first mismatch. Multiplicity of problems matters to IDE surfaces (diagnostics).

7. **Publish a stability statement early:** announce and maintain a README "Compatibility and stability" section like actions-lockfile's: exported surface stable across minor releases; lockfile schema independently versioned; additive schema changes ship in minors; breaking changes bump the schema `version` const. Publish this **before the first** distributed npm release, with `"engines": {"node": ">=18"}` (native `fetch`) to justify zero-dep status.

8. **Zero-dep handling of fetch:** keep the library runtime-dep-zero by depending on global `fetch` behind a thin default client (feature-detectable, overrideable via `deps.fetchGitHub` || a caller creating a `createGitHubClient({fetchFn})` factory). No `undici` import; emit clear diagnostics when global fetch is absent with a clear message ("pass `deps.fetchGitHub` or use Node 18+").

9. **Surfaces from dependabot worth porting as convenience methods on the parsed `Lockfile` model:** `lookupWorkflow(path)` (nil-safe preferred accessor), `isOnboarded(path)` (per-path, never repo-wide), `pinsAction(path, actionRef)`, `hostnameFor(actionRef, home)` (hostname-omission == `home` semantics). Include **deferred** entry-validation: constructor is tolerant (don't strand a mostly-fine lockfile when one unrelated workflow is malformed); expose an explicit `validateDependencyEntries()` step the caller invokes when they care.

10. **Never write in the read layer.** Dependabot Reader's doc makes this an explicit contract; encode in JSDoc: read/verify API returns models and reports; only a separate documented `serialize` + (optional, Node-only, non-core) `writeLockfile` helper performs write I/O. Write code lives in a separate `src/io.ts` (or exported separately so browser/extension bundles can ignore it).

### Draft `src/index.ts` export list

```ts
// --- core: parse + serialize + versions ------------------------------
export { parseLockfile, parseLockfileWithPolicy } from "./lockfile/parse";
export { serializeLockfile, SerializeOptions } from "./lockfile/stringify";
export { validateDependencyEntries } from "./lockfile/validate";
export { LOOKUP constants: LOCKFILE_VERSION, LOCKFILE_PATH, SUPPORTED_LOCKFILE_VERSIONS, MAX_LOCKFILE_SIZE } from "./schema/versions";
export { defaultVersionPolicy } from "./schema/policy";
export { schemaForVersion, EMBEDDED_SCHEMAS } from "./schema/schemas";   // optional export (typed)

// --- model types ------------------------------------------------------
export type { Lockfile, ActionEntry, Pin, ActionRef, ReusableWorkflowRef,
             SemVer, VersionPolicy, ActionMeta, WorkflowPaths } from "./lockfile/types";

// --- errors -----------------------------------------------------------
export { LockfileParseError, LockfileErrorCode,
          LockfileVersionError, LE_FUTURE_VERSION, LE_UNSUPPORTED_VERSION,
          NotParseableError, NotResolvableError, isLockfileError } from "./lockfile/errors";

// --- model conveniences (dependabot-inspired accessors) ---------------
export { lookupWorkflow, isOnboarded, pinsAction, canonicalPinKey, indexKey } from "./lockfile/access";

// --- verify -----------------------------------------------------------
export { verify, VerificationProblem, VerifyProblemCode, VerifyOptions, VerifySummary } from "./verify";

// --- DI seams ---------------------------------------------------------
export type { GitHubClient, RefResolution } from "./github/types";
export { createGitHubClient } from "./github/default-client";   // optional; uses global fetch
export type { Clock, TraceWriter } from "./di";
export { systemClock, noTrace } from "./di";

// (if fs-write helper ships) separate subpath: `gh-action-lock-ts/node`
```

Notes / residual observations:
- `Pin.Canonical()` lowercasing + workflow-path-keeps-case is the actions-lockfile canonicalization rule; mirror it exactly, casing bugs break cross-tool compat silently.
- Cycle detection over `uses:` must be done at parse time (colored DFS) before handing out the Object model, matching the Go invariant.
- Go's `newYAMLParseError` regex-position extraction confirmed regretful: our YAML positions must come from a parser that yields them directly (and any `dependencies:` key the parser stores, keep a node-location side-table like `File.node` → `Position/KeyPosition` methods ported as `lockfilePosition(keyPath)` and `lockfileKeyPosition(keyPath)`).
- ghasum's numeric-ID (owner_id/repo_id) transfer-detection values already exist in the lockfile format itself, so verification can flag "action moved/replaced" without any network call, using just IDs matching against the api resolution — useful problem code.
