# gh-action-lock-ts

Read, verify, and generate [GitHub Actions workflow dependency
lockfiles](https://docs.github.com/en/actions/concepts/security/workflow-dependency-lockfiles)
(`.github/workflows/actions.lock`) in TypeScript.

- Minimal dependencies (never zero for its own sake): stdlib first; otherwise
  small, well-maintained libraries where hand-rolling would invent risky logic.
  Runtime dep today: `yaml`.
- Pure, in-memory core ("bytes in, bytes out"): parsing, validation,
  canonicalization, and deterministic serialization operate on strings and
  typed structs; GitHub API access is injected by the caller through an
  exported `GitHubClient` interface.
- Format-faithful: semantics are ported from the MIT-licensed reference
  sources — [`github/actions-lockfile`](https://github.com/github/actions-lockfile)
  (schema `v0.0.1`–`v0.0.3`, reader invariants, canonicalization, positions)
  and [`github/gh-actions-lock`](https://github.com/github/gh-actions-lock)
  (deterministic serialization, coverage and pin-verification rules).
  Round-trips real-world lockfiles (the producer's own, Pillow's, zizmor's)
  byte-identically.

Built as the engine behind the OWASP GitHub Workflow Updater VS Code extension.

## Installation

```bash
npm install @gh-action-lock-ts/gh-action-lock-ts

# or straight from the repo (no registry account at all — `prepare` builds on install):
npm install github:RichardoC/gh-action-lock-ts
```

Previous releases were published to GitHub Packages as
`@robosana/gh-action-lock-ts` (registry auth required even for public
packages); releases from 0.0.2 onward publish to npmjs.org under the
`@gh-action-lock-ts` scope via OIDC trusted publishing with provenance.

## Quick start

```ts
import { parse, serialize, LockfileParseError } from "@gh-action-lock-ts/gh-action-lock-ts";

const lockfile = parse(text);          // text = the actions.lock contents
lockfile.version;                      // always "v0.0.3": reads normalize in memory
lockfile.dependencies.get("actions/checkout@v4.3.1")?.commit;
lockfile.workflows.get(".github/workflows/ci.yml");

try {
  console.log(serialize(lockfile));    // byte-identical round-trip of `text`
} catch (error) {
  if (error instanceof LockfileParseError) {
    console.error(error.code, error.message); // e.g. LOCKFILE_INVALID_FIELD_VALUE
  }
}
```

Runnable examples with error handling live in [examples/](examples/);
`test/errors-and-examples.test.ts` executes both, so the docs cannot rot.
## Parse & serialize

- `parse(contents, ...paths)` / `parseWithPolicy(contents, policy, ...paths)` —
  bytes in, value out. Structural validation only: unknown fields, version
  policy bounds, duplicate dependency keys (positioned, domain-specific),
  pin-key grammar, ref/commit consistency, positive IDs, canonical GHE
  hostnames, `uses`-graph cycle detection, unsafe workflow-path keys.
  Accepts `v0.0.1`–`v0.0.2` and normalizes in memory (tag/branch → `ref`,
  hostname defaulting, legacy `@ref:algo-hex` pin keys).
  Errors are `LockfileParseError` instances with a machine-readable `code`
  plus 1-indexed `line`/`column`.
- Optional `paths` scopes required-field validation to the entries reachable
  from the given workflow paths (BFS over the composite `uses` graph) - perfect
  for single-workflow tooling.
- `serialize(lock, { homeHost?, header? })` — deterministic, byte-compatible
  with `gh actions-lock` output: sorted keys, single-quoted user values,
  plain schema field names, 4-space indent, standard header. Byte-identical
  for unchanged input.

## Generate. `resolveLockfile(workflows, resolver, opts?)`

The M2 generator port from `gh actions-lock`'s resolver pipeline
(`internal/resolve/discovery.go` + `uses` + `state.go` writer semantics):

- the caller supplies raw `uses:` strings per workflow (the core never
  parses YAML files), plus a `LockfileResolver` — `GitHubClient` plus
  `fetchActionYml`; `FetchGitHubClient` implements all of it on plain fetch.
  Consumers with local composites also inject `readLocalActionYml(path,
  workflowPath)` to read workspace manifests without giving the core fs access.
- composite actions are walked transitively: `action.yml` fetched at each
  pinned COMMIT, parsed by `parseActionMeta` (size-capped), nested remote
  `uses:` become lock entries and per-entry `uses:` edges. Depth capped at
  the runner's composite recursion limit (`DEFAULT_MAX_RECURSION_DEPTH`, 10),
  configurable via `opts.maxDepth`. A cap hit **throws the typed
  `MaxDepthExceededError`** (fields: `maxDepth`, `frontierPins` — the
  unexpanded chain — and guard `isMaxDepthExceededError`) by default — an
  explicit failure, never a silent partial result. Callers wanting the
  upstream CLI's keep-partial-results leniency pass
  `onMaxDepthExceeded: "finding"`: the trip then emits a
  `max-depth-exceeded` finding AND `process.emitWarning` with
  `code "GH_ACTION_LOCK_MAX_DEPTH_EXCEEDED" — the old dual warning.
- workflow lists contain each workflow's direct pins **plus every remote
  action reachable through its local `./` composites**. Local manifests are
  read recursively from the workspace root, with cycle detection and the same
  depth cap. A missing manifest/reader is a `local-action-unresolved` ERROR,
  never silently emitting an incomplete lock; checkout-prefix paths that cannot be
  resolved receive an explicit diagnostic. Remote-composite descendants stay
  in per-entry `uses:` DAG edges rather than being copied into workflow lists.
  Reusable workflow calls are pinned at `OWNER/REPO@REF` — a deliberate,
  documented divergence from upstream issue #179 so generated files pass
  `verifyLocalCoverage`.
- deterministic findings array (ordered by workflowPath, pinKey, kind) and
  a byte-deterministic `text` (the header-on `serialize` output), stable
  regardless of request interleaving (bounded concurrency, default 5).

## Verify (offline). `verifyLocalCoverage(lockfile, workflows)`

Ported from `gh actions-lock --verify-local`. The caller supplies each
workflow's raw `uses:` strings; the checker enforces, per the Go pipeline:

- every remote action `uses:` must have a lockfile pin entry matched by the
  **ref as written** (the runner's lookup rule — tag-keyed entries do not
  cover SHA-pinned uses);
- `sha-as-ref` entries, `ref-changed` mismatches, stale pins no use names,
  untracked workflows, and own-SHA entries with the CLI's exact remediation
  strings;
- without a local-manifest reader, `./local` actions → warnings; `docker://`
  and `${{ … }}` expressions are ignored.

Use **`await verifyLocalCoverageWithLocalActions(lockfile, workflows,
{ readLocalActionYml, maxDepth })`** when local manifests are available. It
expands the same per-workflow local graph as generation: an omitted reachable
pin is a `not-pinned` error, while missing/invalid local manifests fail with
an actionable local-action finding instead of passing coverage silently.

## Verify (online). `verifyPins(lockfile, client)`

Every dependency is re-resolved on GitHub through an injected
`GitHubClient` (default `FetchGitHubClient`, plain `fetch`, optional token):

- symbolic ref now points elsewhere → `moved-ref`
- full-SHA key whose digest disagrees → `commit-mismatch`
- numeric owner/repo IDs no longer match → `transfer` (repo replaced or
  renamed)
- missing refs/repositories/transport (retryable) → `unresolvable`

Findings are deterministic (lockfile order) with a bounded (5-way) request
pool and one identity request per repository. This is a documented subset of
the CLI's full runner-parity pass — Compare-API ancestry and exact-tag
rollback detection are planned follow-ups.

## Constants

`LOCKFILE_VERSION`, `SUPPORTED_LOCKFILE_VERSIONS`, `LOCKFILE_PATH`,
`LOCKFILE_HEADER`, `MAX_PARSE_SIZE` (1 MiB), `CLI_NAME`.

## Compatibility & stability

| Surface | State |
|---|---|
| `parse`, `parseWithPolicy`, `serialize`, constants | **Stable.** Futures follow `github/actions-lockfile` v0.0.3 exactly (byte-parity fixtures pin them) |
| `verifyLocalCoverage` | Stable, matching `gh actions-lock --verify-local` |
| `verifyPins`, `FetchGitHubClient` | Stable APIs; finding vocabulary may gain kinds (additive) as runner-parity lands. `FetchGitHubClient` requires Node ≥18's global `fetch` — Node-only, not for edge/Workers runtimes |
| `resolveLockfile`, `parseActionMeta`, `expandLocalCompositeUses`, `verifyLocalCoverageWithLocalActions` | Experimental until the resolver is field-worn; output already byte-parity with the CLI on the producer's own repository |
| Error classes | `LockfileParseError` (reader), `LockfileSerializeError` (writer; extends the shape so `isLockfileError` guards both) — codes are append-only |

- Semver: 0.x until GitHub's lockfile format leaves preview; breaking reader
  semantics (any parse of a previously accepted file failing) bumps minor
  at minimum. Error `code`s and finding `kind`s never rename — additions only.
- Node: `>=22`, ESM + CJS dual emit, zero side effects. The core never
  touches `node:fs`/`node:net`; all I/O is injected.
- The lockfile format itself is in GitHub public preview; the upstream
  tripwire (`npm run check:upstream` in CI, plus digest-pinned reference
  sources in every test run) flags when GitHub's format moves so this
  library can track it deliberately. Upstream movement is classified
  against a per-repo ignore list (`ignorePaths` in
  `research/go/UPSTREAM-PINNED.json`): changes to files the library ports
  semantics from fail the check, while routine churn (docs, CI workflows,
  release tooling, transport plumbing) only downgrades to a warning until
  the pinned head is conveniently advanced.

## Upstream sources

All format and behavior semantics are ported (with the Go file + function
cited in each doc comment) from these MIT-licensed GitHub projects:

- [`github/actions-lockfile`](https://github.com/github/actions-lockfile) —
  the format: schema `v0.0.1`–`v0.0.3` (vendored under
  `research/go/actions-lockfile`), parser invariants, pin grammar,
  canonicalization, positions, action.yml metadata rules.
- [`github/gh-actions-lock`](https://github.com/gh-actions-lock) — the CLI:
  deterministic serialization (`state_marshal.go`), the resolver pipeline
  (`internal/resolve`), coverage checks (`internal/pipeline`), verification
  semantics (`internal/pin`).

Test fixtures include the producer's own committed lockfiles
(byte-parity goldens) and `python-pillow/Pillow` + `zizmorcore/zizmor`
real-world lockfiles validated in live parity runs.

## License

MIT — see [LICENSE](LICENSE).
