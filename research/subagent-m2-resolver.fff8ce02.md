# M2 resolver report — generate a lockfile from workflows

Status: **complete, committed (`ce68679`), `npm run check` green — 125 tests pass, 0 fail.**

## Modules

| Module | Role |
|---|---|
| `src/action-meta.ts` (new) | Pure `action.yml`/`action.yaml` metadata parsing (port of `github/actions-lockfile` `go/pkg/lockfile/action_meta.go`) |
| `src/github/resolve.ts` (new) | `resolveLockfile()` — BFS DAG generator (port of `gh-actions-lock` `internal/resolve/discovery.go` + `uses` + `lockfile/state.go` writer semantics) |
| `src/github/client.ts` (mod) | `FetchGitHubClient` now implements the full `LockfileResolver` surface; all earlier behavior/tests unchanged |
| `src/errors.ts` (mod) | New `LockfileErrorCode` member `LOCKFILE_ACTION_META_TOO_LARGE` (union appended; no renames) |
| `src/index.ts` (mod) | Exports all new symbols |

## Exported symbols (exact names)

From `./action-meta.ts`: `MAX_ACTION_META_SIZE`, `parseActionMeta(contents: string): ActionMeta`,
`type ActionMeta = { composite: true; uses: readonly string[] } | { composite: false; uses: readonly [] } | { invalid: true; reason: string }`.

From `./github/resolve.ts`:
- `resolveLockfile(workflows: readonly WorkflowUses[], resolver: LockfileResolver, opts?: { maxDepth?: number; concurrency?: number; homeHost?: string }): Promise<ResolveLockfileResult>`
- `type LockfileResolver extends GitHubClient` — adds required `fetchActionYml(owner, repo, ref): Promise<string | undefined>`, optional `fetchActionYmlAt?(owner, repo, path, ref)`, optional `findTagForCommit?(owner, repo, sha)`, optional `findBranchForCommit?(owner, repo, sha)`
- `interface ResolveLockfileFinding { kind, severity: "error"|"warning", pinKey?, workflowPath?, message, remediation?, retryable?, cause? }` — kinds: `ref-unresolvable`, `identity-missing`, `action-yml-missing` (defined, **never emitted** — 404 is a leaf per discovery.go), `invalid-action-yml`, `cycle`, `no-symbolic-ref`, `network`, `max-depth-exceeded`, `invalid-uses`, `invalid-self-repository-ref`, `composite-local`, plus `(string & {})`
- `interface ResolveLockfileResult { ok, lockfile: SerializableLockfile, text, findings }`
- Constants: `DEFAULT_MAX_RECURSION_DEPTH = 10` (resolver.go), `DEFAULT_RESOLVE_CONCURRENCY = 5`, `MAX_DEPTH_EXCEEDED_WARNING_CODE = "GH_ACTION_LOCK_MAX_DEPTH_EXCEEDED"`, `MAX_DEPTH_EXCEEDED_WARNING_TYPE = "GHActionLock"`

## Semantic decisions (Go citations)

1. **Workflows lists are DIRECT-ONLY** — supervisor-approved. `state.go Set`: "The workflow entry holds only the action refs that appear in the workflow file itself"; proven by the vendored upstream fixture `test/fixtures/gh-actions-lock-v0.0.3.lock` (`actions/attest-build-provenance@<sha>` is a dep via `uses:` edges but appears in no workflows list). Transitive DAG lives in per-entry `uses:`. Maintainer note: the upstream *reader's* doc comment (`File.Workmaps`/`LookupWorkflow` "flat, transitive list") **disagrees with the writer** — writer + fixtures are authoritative; do not "fix" the writer back.
2. **Remote reusable workflow uses pin at OWNER/REPO@REF** — supervisor-approved divergence from gh-actions-lock #179 (upstream skips them; the pin grammar cannot express the file path anyway). Rationale: our committed `verifyLocalCoverage` contract requires such a use covered by an owner/repo@ref entry, and a generated lock passes its own verify (tested).
3. **Classification per `uses.go Classify` + `workflowfile.go`**: remote actions lock; `./…`, `docker://`, `${{…}}`, bare `$/…` never lock (self-repo is inherently pinned; this library cannot read the running repo — documented divergence from Go's `ScanSelfRepositoryActions`); malformed refs / `$/…@ref` / multi-`@` / reusable-workflow-in-step are ERROR findings ("never skipped: the workflow would lock without it").
4. **Transitive expansion per `discovery.go`**: path-aware BFS (`ForActionRef` keying), manifests fetched at the **commit, never a moving ref**; missing manifest ⇒ leaf, no finding; `$/path` sibling inside a composite ⇒ same-tarball visit, no self edge, children unioned on the one entry; depth cap `DefaultMaxRecursionDepth = 10` (runner's composite recursion limit) — Go aborts, we keep partials.
5. **Entry semantics per `state.go Set` + `reverse_lookup.go`**: symbolic refs record `ref` as written; a bare-SHA **key keeps the SHA** and `ref` records the discovered tag, then branch (matching the upstream fixture, e.g. `actions/setup-go@4a36011…`/ref `v6.4.0`); reverse miss ⇒ `ref = lowered SHA` + `no-symbolic-ref` WARNING (own-SHA entry, backend rejects it); `identity-missing`/`ref-unresolvable`/`network` ⇒ error finding, entry **omitted** (never partial), `ok: false`.
6. **Depth-cap dual notification (operator steering)**: one `max-depth-exceeded` WARNING finding per unexpanded frontier pin (message names pin, depth, configured max) **plus one guarded `process.emitWarning(message, { code: GH_ACTION_LOCK_MAX_DEPTH_EXCEEDED, type: "GHActionLock", detail })`** per call — never silent, never throwing; guards keep the pure core loadable outside Node.
7. **Cycles**: three-colour DFS parity with `lockfile.ts detectUsesCycle` / `LOCKFILE_USES_CYCLE`; each closing back-edge is dropped so `text` still parses, with a `cycle` ERROR finding.

## Divergences to flag

- Known upstream references still absent: workflow-level expression uses are *skipped* here (Go's `workflowfile.Parse` aborts the whole workflow); no ref narrowing/rewriting (v4 → v4.3.1) — pins key by ref-as-written, exactly what the backend looks up; invalid/oversized manifests warn (`invalid-action-yml`) where Go silently leaf-eds them; `FetchGitHubClient` reads only the first REST page (100 tags/branches) and finds only exact-HEAD branches (no Compare-API ancestry) — the `LockfileResolver` interface allows a richer custom implementation.
- Revival fixes worth knowing: root collection previously double-marked the `seen{}` set (skipping the whole first wave) — now `seen` fills at wave assembly exactly like `discovery.go`; `pickPreferredTag` family gate now follows `tag.go Family` (prefix minus `v`), so `v`-prefixed tags compete.

## Extension adaptation — what the LockfileApi adapter must provide

A `LockfileResolver` (an extension-side object passed to `resolveLockfile`) needs:
- `resolveRef(owner, repo, ref)` and `repoIdentity(owner, repo)` — **already in `GitHubClient`/`FetchGitHubClient`**;
- `fetchActionYml(owner, repo, ref)` → raw action.yml text (**fetched at a commit**); **strongly recommended** optional `fetchActionYmlAt(owner, repo, path, ref)` for sub-actions (`actions/cache/save@v4` has its manifest at `save/action.yml`) — without it sub-action-only remote deps can be missed;
- optional `findTagForCommit` / `findBranchForCommit` — without them **every bare-SHA pin becomes an own-SHA warning entry** (lock still generates; the CLI would reject it at run time).

`FetchGitHubClient` already implements all of the above, so `new FetchGitHubClient({ baseUrl, token })` is a ready `LockfileResolver`. Consuming the result: write `result.text` to `.github/workflows/actions.lock`; treat `ok === false` as do-not-write; findings are deterministic — sorted by `(workflowPath, pinKey, kind)`.

## Tests

- `test/action-meta.test.ts` — 11 tests: ports `action_meta_test.go` (composite fixture 2 uses, node fixture 0, anchors, oversize typed error, exact-max OK), docker/unknown-`using` classification, multi-doc/type-mismatch decode errors, raw-input preservation.
- `test/resolve.test.ts` — 24 tests: transitive DAG + direct-only lists + `parse()` round-trip, visited-set no-rework (fetch counted once per owner/repo@commit), commit-time manifest fetches, reusable-workflow pin + `verifyLocalCoverage` parity, symbolic forward resolution, SHA reverse lookup (tag/branch/own-SHA warning), identity-missing, ref-unresolvable (RefNotFoundError wording), network retryable, 404 leaf, invalid-manifest warning, cycle handling, depth-cap at default 10 and shallow `maxDepth` (`process.emitWarning` asserted via a stubbed+restored capture; deep-but-under-cap asserts no warning), determinism under reversed latencies, workflow-level and composite-internal classification, sub-action manifest union, empty-list merge.
- `test/github-client.test.ts` — +6 tests (raw media type + ref echo + `.yml`→`.yaml` fallthrough, 404/422 → undefined, >1 MiB byte-length rejection, `fetchActionYmlAt`, both reverse-lookup pickers). Pre-existing 84 tests unchanged and green; total **125 pass**.
