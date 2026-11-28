# Quality Review — gh-action-lock-ts (pre-public-npm audit)

Audience: parent orchestrator deciding what must land before a public npm publish.
Method: read the actual source/README/tests/scripts and ~5 widely-respected TS libraries
(evidence below), plus the two prior research notes (`research/libdesign/ts-packaging.md`,
`research/libdesign/api-patterns.md`). Findings cite repo paths/lines.

## 1. Empirical rubric (what "high-quality TypeScript library" means in 2026)

Verified live against GitHub raw, not hearsay:

| Exemplar | What it does | Relevant takeaway |
|---|---|---|
| eemeli/yaml 3.0.0-2 | 37M+ weekly, dual node/browser exports, `files:["dist/"]`, `sideEffects` absent (CJS-first layout dated), funding, prepublishOnly runs clean+test+build | Mature zero-dep lib; copy the commitment, not the layout |
| colinhacks/zod (workspace) | exports-map types-first, `./util`-style subpaths, official funding, `bugs`/`homepage` URLs, TS5.5 workspace but moving to tsdown | Strong docs via examples; types-first exports |
| sindresorhus/type-fest 6.0.3 | ESM-only, `exports` with `types`-first per-branch, `./package.json` subpath, `sideEffects:false`, `engines >=22`, `files` whitelist, MIT+CC0 dual license, `funding`, no runtime build (ships hand-typed `.d.ts`) | The minimal-DX modern SHAPE: sideEffects:false, engines floor, types-first exports |
| pinojs/pino 10.4.0 | CJS max-compat but with `main`/`types`/`browser`/`bin`, coverage gates (95% lines/functions/branches), `attw` (are-the-types-wrong) in `test-types`, `test:smoke` post-pack check, `prepublishOnly` gates | A serious library has mechanical packaging checks (attw) + coverage floors + smoke test |
| chalk/chalk 6.0.1 | ESM-only, `engines >=22`, `sideEffects:false`, `files:["source"]`, hand-typed `d.ts` next to source, xo lint + c8 + `tsc --noEmit` type test | The "types ship next to source, zero build" style is respected at the top end, not just by nano-spawn |
| sindresorhus/nano-spawn 3.0.0 (cited in ts-packaging.md) | ESM-only, raw `source/*.ts` + hand-typed d.ts, no build tool, engines >=22 | tsc-less is respectable but unnecessary here |

Rubric derived from the above, mapped onto the two prior research notes:

1. **Packaging DX** — `sideEffects:false`, `engines`, `exports` map with per-branch `types` first, `./package.json` export, `files` whitelist, legacy `main`/`types` kept in sync, dual ESM+CJS or explicit ESM-only decision, `attw`/publint check, provenance/OIDC publish.
2. **README structure** — quick start within ~3 screens, copy-paste-runnable snippet, error-documentation section, stability/compatibility statement, examples with real output.
3. **API ergonomics** — discoverable entry points (`parse`, `serialize`), typed error classes with machine-readable `code` + positions, options-object config (not long positional args), pure core, injected transport.
4. **Error model** — discriminable errors (typed classes/codes), result-values for non-fatal verification findings, not exceptions; sentinel/is-helpers.
5. **Repo hygiene** — CHANGELOG, CONTRIBUTING, SECURITY, CODEOWNERS, CI matrix, citation/provenance of upstream sources, bugs/homepage/funding.
6. **Tests & CI** — golden fixtures, `node --test` idiom, coverage floors, post-build smoke test, CI gates on every PR.
7. **Release practices** — semver policy, pre-publish gate, provenance, `./package.json` export, version-stability statement.

## 2. What THIS library already does well

- Pure-core discipline is real: `src/lockfile.ts` parses only strings; `src/github/client.ts` injects a `GitHubClient` interface with `FetchGitHubClient` as default; no fs imports in core.
- Deterministic serialization with byte-identical round-trip (tested against real-world lockfiles).
- Fixture-driven golden tests (`test/fixtures`) covering v0.0.1/v0.0.2/v0.0.3.
- README is informative and documents the upstream port per-file (AGENTS.md + doc comments).
- `LockfileParseError` carries machine-readable `code` + line/column; type-guard `isLockfileParseError` exported.
- `verifyLocalCoverage` / `verifyPins` return findings arrays (not throws) — the ghasum/parser pattern.
- `sideEffects: false`, `engines: >=22`, `files: ["dist","LICENSE","README.md"]` already present — matches the type-fest/chalk baseline.

## 3. Gaps, graded

### (1) Packaging/exports (A–F: **C**)
- `exports` only exposes `"."` — no `./package.json`, no subpaths. `main`/`types`/`exports` lack per-branch `types` first (`require` branch points at `./dist/index.js` which is ESM — **the `require` condition is wrong for an ESM-only build**; a CJS consumer would `require()` an ESM file and crash). This is a real release blocker.
- No `pkgroll`/dual emit yet — ts-packaging.md recommends pkgroll 2.x for TS7-aligned dual ESM+CJS; current plain `tsc` emits a single format.
- tsconfig has `rootDir: "src"` but `moduleResolution: nodenext` + `allowImportingTsExtensions` + `rewriteRelativeImportExtensions` — relies on TS7 native behavior; fine, but needs an explicit ESM-only decision and publint/attw gate before publish.
- Missing `./package.json` export (all exemplars expose it).

### (2) README quick start & examples (A–F: **C+**)
- Quick-start snippet imports `parse, serialize, verifyLocalCoverage, verifyPins, FetchGitHubClient` and uses `lockfile.dependencies.get(...)?.commit` — **`Action.commit` is optional (`commit?: string`) so `?.commit` is fine, but `lockfile.position("version")` assumes `parse` returns `ParsedLockfile` (it does); the snippet is mostly runnable**. Still: `verifyPins`/`verifyLocalCoverage` appear in the import but are not used in the shown snippet — an exemplar-grade quick start shows 1–3 actually-exercised calls.
- No examples/ directory, no error-handling section, no stability/compatibility statement, no examples of "what does the findings array look like."
- README example YAML is plausible but unverified offline; recommend a `README.test.ts` style smoke test.

### (3) API surface ergonomics (A–F: **C**)
- `parse`/`parseWithPolicy` take `...paths` (positional rest) rather than options objects — inconsistent with `serialize(lock, opts)`, `resolveLockfile(workflows, resolver, opts)`, `verifyPins(lockfile, client, opts?)`, `verifyLocalCoverage(lockfile, workflows)`. Mixed arity conventions make cold-start discovery harder.
- Barrel is 127+ exports (`src/index.ts` ~125 lines). Exemplars like zod and yaml expose a small top-level face + subpaths. Recommend a curated `./core` or at least documented subpaths if peer-facing API grows.
- `LockfileParseError` is used for **writer-side** value errors (`src/serialize.ts` throws it with `LOCKFILE_INVALID_FIELD_VALUE` for invalid values, and `src/action-meta.ts` for size). Recommended: a dedicated `LockfileSerializeError` (or a widening of `SerializeOptions` to return findings) so writer-side callers can discriminate parse vs serialize failure. This is defensible but not ideal for retry logic.
- Error model does NOT distinguish `NotParseable` vs `NotResolvable` (dependabot lesson) — single class with `code` is fine, but a `isLockfileParseError` guard should also expose a `kind` ("parse" | "serialize" | "action-meta") or a subclass.

### (4) Input validation / DoS (A–F: **B**)
- `MAX_PARSE_SIZE` enforced. `action-meta.ts` size-capped. Good.

### (5) Repo hygiene (A–F: **F**)
- **No `.github/` CI matrix at all** (verified: `find .github` returns nothing) — no lint, no tests on PRs, no release workflow, no provenance.
- No CHANGELOG.md, CONTRIBUTING.md, SECURITY.md, CODEOWNERS, examples/, no `bugs`/`homepage`/`funding` in package.json, no `repository` URL with full format (`github:OWASP/gh-action-lock-ts` shorthand is fine but no `bugs`), no provenance config.

### (6) Tests & coverage (A–F: **B**)
- 10 test files, golden fixtures under `test/fixtures` — good shape. No coverage gate (pino uses 95% thresholds; we should at least report coverage via `node --experimental-test-coverage`).
- No post-build smoke test (pino style).

### (7) Versioning/stability docs (A–F: **F**)
- README has a one-line "Early development" note — no explicit stability table (stable vs experimental), no semver commitment, no "Compatibility and stability" section (actions-lockfile and dependabot lead with one).

### (8) Naming / ergonomics question (5)
See (3): `LockfileParseError` for writer-side errors is not ideal — recommend a `LockfileSerializeError extends LockfileParseError` (with its own `code` set) or a parallel `LockfileWriteError`. Cheap fix, real DX win for discriminating retry logic.

### (9) Naming / ergonomics question (6)
127+ exports in one barrel. Recommend: keep `.` as the curated top-level surface; add `gh-action-lock-ts/github` for transport-only imports; document which exports are stable vs experimental. Not blocking, but the exemplar bar (zod/yaml expose narrow named entry points, not 127-symbol bags) is met by trimming + documenting, not necessarily subpaths.

### (10) Naming / ergonomics question (7)
Quick-start snippet is close but not copy-paste runnable verbatim: `parse(...)` returns `ParsedLockfile` (has `position`), `serialize(lockfile)` takes `SerializableLockfile` (a structural subset) — passes fine at runtime, but TS types require the snippet to hold the whole `Lockfile` object; it compiles today. No runnable examples directory — that's the bigger gap.

### (11) Engine/OS assumptions (8)
- `engines.node >=22` is correct and matches type-fest/chalk. No OS assumptions beyond Node (no `node:net` imports in core — good). `FetchGitHubClient` relies on global `fetch` (Node 18+) — fine, documented default.

### (12) CI / verification (A–F: **F**)
- No CI workflow. For an npm-published library, at minimum: typecheck + tests on PRs, and a `prepublishOnly` gate (build + test + attw/publint).

## 4. Prioritized improvement list

**Before any public npm publish (blockers):**

1. **Fix `exports`/`main`/`types` so CJS is either real or absent** — ESM-only package with correct `exports` (`.` with import-only `types`/`import`, optional `node` condition), or land pkgroll 2.x for dual emit per `research/libdesign/ts-packaging.md`. Add `./package.json` export. — Effort M — blocker.
2. **Add `attw` + `publint` check to `prepublishOnly`** (pino/type-fest pattern). Effort S — blocker.
3. **Add CI** (`.github/workflows/ci.yml`): `npm ci`, `npm run check`, on Node 22 + 26. Effort S — blocker.
4. **README quick-start & examples verified against actual types**; add an `examples/` dir (1–2 runnable snippets). Effort M — blocker.
5. **Compatibility/stability section** (what's stable, what's experimental, semver policy, citation to upstream semantics) — the #1 exemplar-visible tell is missing today. Effort S — blocker.

**After first publish (polish):**

6. LockfileParseError split: keep `LockfileParseError` for reader, add `LockfileSerializeError` for writer-side values. Effort S.
7. CHANGELOG.md + CONTRIBUTING.md + SECURITY.md (or SECURITY policy) + `bugs`/`homepage`/`funding` in package.json. Effort S/M — do at 0.1.0.
8. Curated `./github` subpath + exports `./github/*` for transport-only imports; document which exports are stable. Effort M.
9. Coverage gate (report only at first, then 95% or similar) + post-build smoke test. Effort M.
10. Citation/provenance note (LICENSE headers + a short "Upstream" section in README citing `github/actions-lockfile` and `github/gh-actions-lock` MIT sources by path, like AGENTS.md does). Effort S.
11. Provenance/OIDC publish pipeline (`npm publish --provenance`) + trusted publishing. Effort M — post-1.0.

## 5. Verdict

The API shape would NOT embarrass the library next to zod/yaml-class tooling — the pure-core + injected-transport + findings-report design is genuinely strong and matches the two-reference-codeport family. It would, however, **look unfinished next to them** on polish: no `exports` map correctness for CJS consumers, no CI, no stability section, no CHANGELOG/CONTRIBUTING/SECURITY, no examples, error taxonomy without writer-side split. The library is a credible 0.x candidate; do the 5 blockers first, ship, then polish.

## 6. Top-5 summary

**Before publish:** (1) exports/dual-emit fix, (2) attw+publint gate, (3) CI workflow, (4) verified quick-start + `examples/`, (5) stability & compatibility section.
**After publish:** (1) split writer-side error class, (2) CHANGELOG/CONTRIBUTING/SECURITY + funding/bugs, (3) subpath ergonomics, (4) coverage gate + smoke test, (5) provenance + OIDC release pipeline.

## Residual risks

- `parse()` position handling: `line`/`column` semantics untested for the `position()` method in the README snippet — verify by hand or in a smoke test before shipping the snippet as runnable.
- `FetchGitHubClient` default behavior on Node 22 (no flag needed) and on Vercel/Workers-style runtimes is untested — keep documented as Node-only.
- No golden test covers the `require()`-vs-`import` resolution path — attw will catch misalignment.

Files read: `src/index.ts`, `src/lockfile.ts` (lines 1–120), `src/serialize.ts` (1–100), `src/errors.ts`, `src/github/client.ts` (1–60), `src/github/resolve.ts` (160–210), README.md, package.json, tsconfig.json, AGENTS.md; exemplar evidence via raw.githubusercontent.com (zod/yaml/type-fest/pino/chalk) and `research/libdesign/ts-packaging.md`, `research/libdesign/api-patterns.md`.
