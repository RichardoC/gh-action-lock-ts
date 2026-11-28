# Verify-layer subagent report

Offline-stage lockfile *verification* layer for gh-action-lock-ts: offline
workflow coverage ("verify local"), an injected GitHub API transport, and
online pin verification — all ported from the MIT-licensed
`github/gh-actions-lock` Go sources under `research/go/gh-actions-lock`.
No new runtime dependencies (`yaml` remains the only one); all I/O flows
through injected interfaces per the project's ground rules.

## Modules created

### 1. `src/verify-local.ts` — offline lockfile coverage check

Ported from `internal/pipeline/verify_local.go` (VerifyLocalCoverage), the
structural validators it drives via `checks.RunChecks(pw, lf, nil)`
(`internal/pipeline/checks/{run,structural}.go`),
`cmd/gh-actions-lock/verify.go` (`appendOwnSHAEntryFindings`,
`ownSHAEntryFinding`), and `internal/lockfile/state.go`
(`OwnSHAEntries`, `RecordsOwnSHA`). The module never parses YAML and never
does I/O: the caller supplies each workflow's raw `uses:` strings.

Exported symbols:
- `verifyLocalCoverage(lockfile: Lockfile | ParsedLockfile, workflows: readonly WorkflowUses[]): VerifyLocalResult`
- `WorkflowUses { path, uses: readonly string[] }`
- `VerifyLocalFinding { kind, severity: "error"|"warning", workflowPath?, uses?, pinKey?, message, remediation? }`
- `VerifyLocalFindingKind` = `"not-pinned" | "invalid-workflow" | "invalid-self-repository-ref" | "sha-as-ref" | "ref-changed" | "stale" | "local-action"`
- `VerifyLocalSeverity`, `VerifyLocalResult { ok, findings }`

Rules ported (each cites the Go file+function in its doc comment):
- `checkUntracked` — a workflow with no remote refs and no lockfile entry
  is an error ("workflow has no lockfile entry").
- `checkNotPinned` — the runner matches the use by the ref **as written**:
  a tag-keyed entry does NOT cover a `uses:` naming its commit (still
  missing), and `knownAction` (owner/repo pinned at another ref) suppresses
  not-pinned only for non-SHA uses (RefChanged wins those). Sub-action
  paths (`owner/repo/path@ref`) match the repo-granularity key; reusable
  workflow files (`.github/workflows/x.yml@ref`) are remote refs too.
- `checkSHARecordedRef` — a workflow entry that records its own SHA as its
  ref, which the use still names, is a not-pinned error (backend rejects
  the pin).
- `checkShaAsRef` — bare-SHA `uses:` is a warning, covered or not.
- `checkRefChanged` — same action pinned at a different ref is an error
  (`workflow uses ref "x" but lockfile pins "y"`); full-SHA uses are exempt.
- `checkStale` — a recorded pin no use names by its key is an error
  (the `lockfile.RootUse` exact-key rule, incl. SHA-case folding).
- `localActionFindings` — every `./…` path is a local-action warning;
  `docker://` and `${…}` expressions are ignored per source.
- `$/…` self-repository uses need no coverage; `$/…@ref` is an
  InvalidSelfRepositoryRef error (workflowfile.SelfRepositoryRefHasVersion).
- Full SHAs are folded to one spelling when matching keys
  (`lowercaseSHAs` in parse.go + `lockfile.CanonicalRef`); the reader
  preserves legacy on-disk key casing, so both sides are folded at lookup.
- Repo-level own-SHA findings (verify.go `appendOwnSHAEntryFindings`) with
  the exact remediation strings: covered-suppression via the sha-recorded
  and stale rules' entry identities; "used by no workflow" → *drop it*,
  held only by a composite parent → *upgrade or replace …*, listed by an
  unscanned recorded workflow → *run without workflow paths to record…*.
- Workflow keys lookups normalize the caller's path (`./`-stripped,
  slash-cleaned — `workflowfile.KeyFromPath`); result `workflowPath`
  echoes the caller's own spelling. Untracked fires per source even when
  a `./`-prefixed path matches under its normalized key.

### 2. `src/github/client.ts` — injected GitHub API transport

Ported from `internal/ghapi/refs.go` and `internal/ghapi/repos.go`
(endpoint shapes, lookup order, escape rules, 404/422-as-not-found), and
`internal/ghapi/refname.go` (`ValidRefName`/`DescribeName`, so refused
names are never looked up). Node's built-in fetch only.

Exported symbols:
- `GitHubClient { resolveRef(owner, repo, ref): Promise<{ commit, kind: "tag"|"branch"|"sha" } | undefined>; repoIdentity(owner, repo): Promise<{ ownerId, repoId } | undefined> }`
  — `undefined` always means definitively not-found, never a transport
  failure.
- `FetchGitHubClient implements GitHubClient` — constructor
  `{ baseUrl? = "https://api.github.com", token?, fetchImpl? }`; headers
  `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`,
  `Authorization: Bearer …` when a token is given; token optional.
- `refNames` order: `git/ref/tags/{ref}` then `git/ref/heads/{ref}`, exact
  qualified name only (a listing/prefix answer doesn't count), an existing
  tag always wins even when it peels to no commit; full SHAs resolved via
  `commits/{ref}`; annotated tags peel via `commits/{qualified}`.
- `escapeBranchPath` percent-escapes each slash-delimited segment while
  keeping the separators (branch names like `releases/v4` form valid
  `git/ref` paths); `commits/{ref}` percent-escapes the slashes, matching
  Go verbatim.
- `repoIdentity` reads `id` / `owner.id` from `/repos/{owner}/{repo}`;
  zero IDs raise (mirrors `RepoIDs`).
- `GitHubClientError` with `code: "http" | "network" | "invalid-response"`,
  `status`, `url`; `DEFAULT_GITHUB_API_BASE_URL`,
  `FetchGitHubClientOptions`.

### 3. `src/github/verify-pins.ts` — online pin verification

Exported symbols:
- `verifyPins(lockfile, client, opts?: { concurrency? = 5 }): Promise<VerifyPinsResult>`
  (a fully determined Promise, not an async iterable: results are collected
  per-entry and flattened in the lockfile's dependency order, so they are
  deterministic regardless of completion order; a concurrent bounded
  worker pool — cap 5 — issues the requests, one identity request per
  repository shared across entries, mirroring ghapi's singleflight).
- `VerifyPinsFinding { kind, severity, pinKey, expected?, actual?, retryable?, message, remediation? }`
- `VerifyPinsFindingKind` = `"moved-ref" | "commit-mismatch" | "transfer" | "unresolvable"`,
  `VerifyPinsSeverity`, `VerifyPinsResult { ok, findings }`,
  `VerifyPinsOptions`.

Semantics per dependency (Go citations in code):
- Symbolic recorded ref re-resolved → other commit = **moved-ref**
  (warning, `MarkRefMoved` detail "ref x now resolves to A, lockfile pins
  B", remediation "run `gh actions-lock --relock` …").
- Full-SHA key: existence + digest confirmed via `resolveRef(sha)`;
  different commit = **commit-mismatch** (error).
- Identity vs recorded `owner_id`/`repo_id`: changed `repo_id` =
  **transfer** error (parity.go `idChanged` → RepoReplaced wording), a
  changed `owner_id` alone (repo_id intact) = **transfer** warning (the
  runner-follows-redirect class of RepoRenamed).
- Failures = **unresolvable** (error): ref missing inside a readable repo
  ("ref x does not exist in owner/repo") vs repo gone ("missing or not
  visible to this token") are distinguished, missing SHAs worded like Go's
  MissingRef, a ref that exists but peels to no commit reported
  unreachable-style, and transport errors carry `retryable: true`
  (ReachabilityUnknown).
- Digest comparisons are hex case-insensitive on both sides (Go
  `strings.EqualFold`); the digest hex is parsed locally
  (`digestHex`, ported from `lockedPin.SHA`) — no reader change needed.

**Documented simplification** (cited in the module doc): this is a
scoped subset of gh actions-lock's runner-parity pass
(`internal/pipeline/parity.go`). Future M2 work, explicitly deferred:
Compare-API ancestry to split ref-moved vs unreachable-pin
(`ghapi.CompareCommits`), exact-tag rollback → tag-commit-mismatch,
repo rename detection by canonical full name (`RepoRenamed` needs the
repo's `full_name`; this client surface carries numeric identity only),
and reverse tag lookup via `internal/resolve/pick.go`.

## Barrel exports (`src/index.ts`)

All of the above are re-exported from `src/index.ts` (no other file
modified there).

## Divergences from the Go sources (all documented in-module)

1. verify-local: a malformed `uses:` value is reported per-string and the
   remaining checks still run, where Go aborts the workflow with an
   InvalidWorkflow load error — the caller supplies pre-extracted strings,
   not files. Finding kind `invalid-workflow` carries the same
   "could not parse workflow: …" wording.
2. verify-local: findings repeat input paths verbatim (Go reports the
   as-discovered path); lockfile key lookup still normalizes `./` and
   backslashes.
3. verify-pins: per-entry `hostname` fields are ignored — one injected
   client verifies everything; multi-host lockfiles must be split per
   client by the caller (parity's per-host `ForRepo` routing is out of
   scope).
4. verify-pins: full-fidelity categories are deferred to M2 (above).
5. verify-local `dependency.entries` lookup: `kr.Owner`/`kr.Repo` are
   already lowercase from `parsePin`, matching `parseWorkflowDeps`.

## Tests (all offline; `node:test`)

- `test/verify-local.test.ts` — 18 tests: covered/sub-action reuse,
  uncovered use, local/docker/expression classification, untracked
  workflow, tag-vs-commit and sha-vs-tag key matching per
  `checkNotPinned`/`RootUse` (incl. uppercase-SHA folding), ref-changed,
  stale, own-SHA entry reporting (used, orphan, held-by-parent,
  listed-by-unscanned-workflow, and stale-suppression), `$/…` handling,
  remote vs local reusable workflows, malformed uses, order.
- `test/github-client.test.ts` — 11 tests: tag-before-branch order,
  slash-bearing branch escaping, annotated-tag peel URL, full-SHA via
  commits API, tag-wins-when-unpeelable, 404/422-as-undefined,
  prefix-answer rejection, refused ref names (0 requests) vs `refs/`
  names (looked up, never resolve), identity + zero-ID error, HTTP
  status/network error typing, baseUrl default/strip, header set,
  interface satisfaction. All through an injected `fetchImpl` fake.
- `test/verify-pins.test.ts` — 14 tests: clean pass (incl. hex-case
  insensitivity both directions), moved tag, sha-key existence/digest,
  commit-mismatch, transfer (repo-Id error vs owner-Id warning),
  unresolvable ref-missing vs repo-gone vs missing-SHA, retryable
  transport errors (ref + identity), identity not requested when
  unneeded, unpeelable ref, concurrency capped at exactly 5 with
  reverse completion order + deterministic output order, one identity
  request per repo, Promise typing.

Full suite: **84 tests pass** (41 pre-existing + 43 new); `npm run check`
(`tsc --noEmit` + `node --test test/`) is green. No changes to
`package.json` (the pre-existing unstaged `require` export tweak observed
on the branch is not mine and was left untouched), no reader/serializer
edits (`lockfile.ts`, `pin.ts`, `uses.ts`, `serialize.ts` untouched).
