# `gh-action-lock-ts` — Packaging research for a zero-runtime-dependency TS library (Nov 2026)

**Scope**: build/output strategy, `exports` map, engines, test runner, publishing hygiene, stability docs, exemplar libraries, TS7 breaking changes. All version numbers below were verified live against `registry.npmjs.org`, `devblogs.microsoft.com`, `nodejs.org`, and the GitHub API on 2026-11-2x unless cited otherwise.

## 0. Ground truth verified this session

| Fact | Value | Source |
|---|---|---|
| TypeScript stable | **7.0.2** (`latest`); `7.1.0-beta` on `beta`; `7.1.0-dev.20261127.1` on `next`; TS7.0 released **July 8, 2026** | `registry.npmjs.org/typescript` dist-tags; devblogs "Announcing TypeScript 7.0" |
| TypeScript 7 engines | `node >=16.20.0` | `typescript@7.0.2` package.json |
| Node current | **26.13.1 "Lithium" (LTS)**, released 2026-11-11; 27 alpha exists | nodejs.org `/en/blog/release/v26.13.1` |
| tsup | **9.0.0**; engines `^22.18.0 \|\| ^24.11.0 \|\| >=26.0.0`; optional peers include `typescript >=4.5.0` and `@microsoft/api-extractor ^7.36.0` | `registry.npmjs.org/tsup` |
| unbuild | **3.6.1** (`type: module`, ESM-only preferred default exports `./dist/index.mjs` only); peer `typescript ^5.9.2` (not yet updated for 7) | registry |
| pkgroll | **2.29.1** (2026-11-13; `3.0.0-beta.1` exists); peer `typescript: ^4.1 \|\| ^5.0 \|\| ^6.0 \|\| ^7.0` — **explicit TS7 support** | registry + github releases |
| vitest | latest **5.1.2**; the "V4" line is frozen at 4.1.12; engines `^22.12.0 \|\| ^24.0.0 \|\| >=26.0.0` | registry dist-tags |
| @microsoft/api-extractor | 7.60.2 (2026-11-27) but **bundles `typescript: 6.0.3` as a runtime dep** — TS7 API not yet wired in (TS7's LSP-era API only landed in 7.1-beta) | registry |
| `yaml` | 2.9.1 (2026-09-11), CJS+dual-node/browser exports, zero deps | registry |
| nano-spawn (sindresorhus) | 3.0.0 (2026-11-14), ESM-only, `sideEffects: false`, d.ts shipped **untranspiled in `source/`** | registry |

## 1. Build + output strategy in the TS7 era

**What changed with TS 7.0 (verified from the official announcement, devblogs.microsoft.com/typescript/announcing-typescript-7-0/):**

- TS7 = the Go native port; 8–12x faster builds; new `tsc` binary in the standard `typescript` package; `@typescript/native-preview` is retired, nightlies move to `typescript@next`.
- **TS 7.0 ships no programmatic compiler API** — the API arrives in **7.1-beta** as split entry points (`typescript/sync`, `typescript/async`, `typescript/ast`, `typescript/fs`, ...). Anything that links against the TS JS API (api-extractor, older bundler dts plugins, typescript-eslint) must keep TS 6 via `@typescript/typescript6` / the npm-alias trick `typescript: "npm:@typescript/typescript6@^6.0.2"`.
- New CLI flags: `--checkers N`, `--builders N` (parallel `--build` project-reference builders — monorepo speedup), `--singleThreaded`.
- **TS7.0 is behaviorally = TS6.0 with hard enforcement of 6.0's deprecations.** Library-relevant hard errors / new defaults (this is the big one for tsconfig choices):
  - `strict: true` by default; `module` defaults to `esnext`; `target` defaults to current stable ES (just before esnext).
  - `noUncheckedSideEffectImports`, `stableTypeOrdering` default-on.
  - **`rootDir` now defaults to `./`** — add `"rootDir": "./src"` explicitly to keep output layout (the single most "surprising" change per the TS team).
  - **`types` now defaults to `[]`** — list `["node"]` explicitly in a library tsconfig.
  - Hard-removed: `moduleResolution: node|node10|classic` (use **`nodenext`** or **`bundler`**), `module: amd/umd/systemjs/none`, `baseUrl`, `target: es5`, `downlevelIteration`, `esModuleInterop: false`, `alwaysStrict: false`, namespace `module` blocks, `asserts` import-attribute keyword (use `with`), `/// <reference no-default-lib />`.
  - Template-literal type inference now splits on **Unicode code points**, not UTF-16 code units (`${infer Head}` of `"😀abc"` is `"😀"`, not `"\ud83d"`). Relevant to us: if we write fancy literal types over workflow paths/keys, don't assume surrogate-pair math.
  - `libReplacement: false` default (from TS6.0's lib-replacement work).
- TS 7.1-beta adds: import-attribute ambient declarations (`declare module "*" with { type: "json" }`), source-phase imports, `--target es2026` (stabilizes `JSON.rawJSON()`, `Error.isError()`, `Uint8Array` base64/hex helpers, `Iterator` methods, `Array.fromAsync()`). TS7.1 doc explicitly says **libraries should not ship ambient `declare module "*.css"`-style declarations** in their packages.

**Tool-by-tool verdict for a zero-runtime-dep lib:**

| Tool | Dual ESM+CJS + d.ts? | TS7 status | Comment |
|---|---|---|---|
| plain `tsc` (TS7 native) | ❌ single format per invocation. You can dual-emit with two tsconfigs + `tsc --build`, but you get duplicated `.js`/`.d.(c|m)ts` twiddling; works but is exactly the toil TS7's `--builders` speeds up, not eliminates. `verbatimModuleSyntax` + `module: nodenext` is fully supported. | ✅ first-class — TS7's whole point | Zero extra deps, cleanest possible output, keeps source-file structure. |
| **pkgroll** | ✅ zero-config from `exports` map: emits `.mjs`/`.cjs` + `.d.mts`/`.d.cts`, minify/mangling off by default. | ✅ peer `^…\|\| ^7.0` (verified in 2.29.1) | Rollup-based, reads your package.json `exports` as the build config. Small-output philosophy. |
| tsup 9.0 | ✅ (esbuild) but `--dts` pulls in api-extractor (which still embeds TS **6.0.3**) — TS7-native types compile can't be used through its dts path yet | ⚠️ runtime bundling fine with TS7, dts pipeline lags | Also the heaviest toolkit here (esbuild/rollup/swc optional peers). |
| unbuild 3.6 | ESM-first; dual possible (`.mjs` + `.cjs`) with `mkdist`/rollup | ⚠️ peer still `typescript ^5.9.2` | Nuxt/tstack-oriented; overkill and behind on TS7. |

**Recommendation:** ESM+CJS **dual**, built with **pkgroll 2.x** — one devDep chain (pkgroll + typescript + @types/node), TS7-confirmed, and the `exports` map *is* the config. Fallback/alternative if we want absolute minimal tooling: plain `tsc` ESM-only output + `module: nodenext` (downside: anything `require()`-ing us in the extension's CJS build needs the dual output — VS Code's esbuild handles ESM sources fine, so ESM-only is acceptable for that consumer specifically, but dual is safer for general npm consumers).

`verbatimModuleSyntax: true` and `moduleResolution: "nodenext"` are baseline in 2026 — they are what makes `export type` erasure and `.js`-extension imports explicit, and both are hard-required (or hard-default) in TS6/7.

## 2. `package.json` `exports` conventions (2026) + engines

Canonical dual-format shape (matches vitest, tinyglobby, manypkg-era publish standards):

```jsonc
{
  "type": "module",
  "main": "./dist/index.cjs",            // legacy fallback, optional
  "module": "./dist/index.js",          // bundler hint, optional
  "types": "./dist/index.d.ts",         // legacy TS<4.7 fallback, optional
  "exports": {
    ".": {
      "import": { "types": "./dist/index.d.mts", "default": "./dist/index.mjs" },
      "require": { "types": "./dist/index.d.cts", "default": "./dist/index.cjs" }
    },
    "./package.json": "./package.json"
  }
}
```

Rules that survived 2025–2026 churn (all observed in exemplars below):
1. **Per-branch `types` conditions come first** inside each `import`/`require` group — `.d.cts` for the `require` branch, `.d.mts`/`.d.ts` for `import`. This is required for correct dual types resolution; `.d.cts`/`.d.mts` matching is the 2026 norm.
2. Always expose `./package.json`. Do **not** use a top-level `"types"` inside `exports` groups after the branch conditions.
3. `sideEffects: false` on a pure library (enables consumer tree-shaking; only true when we genuinely have no module-level side effects).
4. **engines**: `"node": ">=26.0.0"`. Note what real 2026 packages do: tsup 9 and vitest 5 list all supported lines (`^22.18.0 || ^24.11.0 || >=26.0.0`). For our library, since VS Code extensions must run on whatever Node the ext host provides (which is fixed per VS Code version, currently 22/24 lines even though *our* dev machine targets 26), a **pragmatic engines floor of the lowest Node the consuming extension can run** is safer: `"node": ">=22"` (nano-spawn 3.0 chose exactly this). If we want "Node 26 only", use `">=26.0.0"` — npm warns but does not block install; `engine-strict`/pnpm enforce it. Given the brief says Node 26 target but the extension host may be older, recommend **`">=22"`** unless the parent confirms the extension's minimum VS Code.
5. `type: "module"` + dual files is the mainstream; `type: commonjs` dual-fiber (yaml 2.x does CJS with node/browser conditions) is the legacy pattern — avoid for new code.

## 3. Testing: `node:test` vs vitest

| | `node:test` (`node --test`) | vitest 5 |
|---|---|---|
| Deps | **0** (built-in since 18; stable since 22) | 3+ devDeps (vitest, @vitest/coverage-v8, vite peer) |
| TS input | **Node 26 runs `.ts` test files natively** (type stripping stable since 23.6, on by default; no build step needed for tests) | first-class, plus extra power (projects, UI, browser mode) |
| Match with consumer | The consuming GitHub-Workflow-Updater extension **already runs `node --test`** — same test idiom reduces toolchain divergence | introduces a second paradigm |
| Features | t.assert + `describe/it`/`test()`, mocks, snapshot (26 has `assert.snapshot` now), glob default `**/*.test.{js,ts,...}`, watch via `--test --watch`, coverage via `node --experimental-test-coverage` (stable-ish, c8-quality V8 coverage) | richer mock/spy, expect matchers, fixture system, sharding, coverage v8 first-class |
| Type-safety of tests | `node:test` shipped its own types; @types/node 26 has them | first-class |

**Verdict: `node:test`, zero hesitation.** Zero deps matches the library's identity; zero config; runs against the *shipped* dual output or against raw `.ts` (type-stripped) sources — recommend testing the raw TS sources at dev time (fast, no build needed on Node 26) plus a smoke test after build. vitest's only wins (parallel sharding, browser mode, rich matchers) matter for app-scale suites, not a ~1k-LOC schema/lock logic library. Test deps are devDeps either way, so the "zero runtime deps" constraint doesn't discriminate — simplicity does.

## 4. Publishing hygiene for a minimal lib

- **`files`**: whitelist `["dist", "README.md", "LICENSE"]` (+ maybe `schema/*.json` if we ship the workflow-lock schema). Reduces npm tarball and surfaces accidental publishes. (Many libs omit it and rely on `.npmignore`; whitelist is the 2026 consensus.)
- **`sideEffects: false`** (we're a pure API lib).
- **`type: "module"`** with explicit per-condition files (above).
- **Dependencies sections**: `dependencies: {}` (empty — the hard constraint), no `peerDependencies` (peers are for plugins/host integration, e.g. typescript->_ isn't us), no `optionalDependencies`. `devDependencies` hold everything: typescript, pkgroll, @types/node, plus `@publint` (validate exports map) optionally.
- **Bundled types: tsc/pkgroll `.d.ts` vs api-extractor**: For a single-entry-point library, **rollup d.ts via api-extractor is overkill and currently pins TS 6.0.3** (api-extractor 7.60.2 dependency, verified). Generated `.d.ts` from `tsc`'s `--declaration` (what pkgroll emits per-condition) is standard for libraries of this size. api-extractor only pays off for multi-monorepo d.ts rollups + strict API review gates. **Use plain generated d.ts.**
- **`repository.directory`**: set if the package will live in a subfolder of the GitHub-Workflow-Updater-Extension monorepo (needed for provenance/repo links): e.g. `"repository": { "type": "git", "url": "git+https://github.com/<org>/<repo>.git", "directory": "packages/gh-action-lock-ts" }`.
- **Provenance + OIDC**: npm provenance is mature (docs: https://docs.npmjs.com/generating-provenance-statements). CI: `id-token: write` permission + `npm publish --provenance` from github.com runners; no PATs. Pair with `--access public`. Also enable in the workflow: `NODE_AUTH_TOKEN: ${{ secrets.GITHUB_TOKEN }}` against npmjs OIDC trusted publishing (npm trusted publishing supports GitHub Actions in 2026). Alternative simplified supply chain: continue `yaml` project's use of the `pkgjs/create-pull-request`-era helper — but direct OIDC is now the default.
- Misc 2026 checks: `packageManager` field optional; keep `"exports"` and legacy fields in sync or drop legacy fields entirely (publint will flag drift); `publishConfig` if scoped; `npm pkg` sanity via `npx @publint`.

## 5. Versioning & stability docs patterns

- Match upstream semantics: this library ports `github/actions-lockfile` semantics, so consider 0.x until parity tests pass, then 1.0 with semver thereafter. Node/node:test ecosystem convention: `1.x` once API frozen.
- Experimental APIs: two dominant patterns in 2025–2026 exemplars:
  * **Subpath un-experimental**: TS 7.0's own `exports` map keeps `/unstable/*` subpaths for experimental APIs (`typescript/sync`, `typescript/ast`...) — a consumable, documented way to mark experimental surface without breaking `"."` consumers.
  * **Symbol-gated flags**: `ts-feature-flags`-style option objects, or classic `experimental: true` opt-in args that we may drop later as a minor.
- For us: keep the stable parse/validate/merge API at `"."`, use `experimental.*` options or an `./experimental` subpath for anything mirroring unsettled parts of gh-actions-lock behavior; document per-field stability in README table (Sindresorhus/readme "API > stabilization" header pattern). Publish prereleases as `2.0.0-beta.x` / `next` dist-tag like TS/vitest do.

## 6. Exemplar libraries (verified package.json fields)

1. **`yaml` 2.9.1** (eoma, 2026-09; 37M+ weekly): `dependencies: {}`, `type: commonjs`, exports with `node` + `types` + browser `default` conditions, `engines node >=14.6`, no `files`/`sideEffects`. Lesson: long-lived zero-dep lib, node/browser condition strategy; but its CJS-first layout is dated — copy the *zero-dep commitment*, not the layout.
2. **`nano-spawn` 3.0.0** (sindresorhus, 2026-11-14): ESM-only, `engines node >=22`, `sideEffects: false`, **ships raw `source/*.ts` with hand-typed `.d.ts` and no build** (tsc redeclares public surface). Lesson: the most radical minimal pipeline — no build tool at all; only viable because Node consumers run type-stripping. We don't need to go this far, but it proves "tsc-less" is respectable in 2026.
3. **`tinyglobby` 0.2.17** (tinylibs, 2026-05-30): dual ESM+CJS (`dist/index.mjs` / `dist/index.cjs`) built with **pkgroll**, `sideEffects: false`, `engines node >=12`, `"./package.json"` export. Lesson: this is the exact modern minimal-dep dual-format shape, and it validates pkgroll for TS7-adjacent Node libs.

## 7. Recommended toolchain (concrete)

**devDependencies (exact, verified versions):**

```
typescript              ^7.0.2        # native tsc; 7.1.0-beta optional
pkgroll                 ^2.29.1       # dual .mjs/.cjs + .d.mts/.d.cts; TS7 peer
@types/node             ^26.13.0      # matches target Node; provides node:test/reflect types
@publint                ^0.3          # exports-map linter at publish time (optional but cheap)
```

No tsup (esbuild+rollup bloat, api-extractor dts lag), no vitest, no unbuild. Zero runtime deps, zero peer deps.

**tsconfig.json baseline (TS7-aware):**

```jsonc
{
  "compilerOptions": {
    // language
    "target": "es2022",                // es2026 ok on Node 26 if 7.1 types needed; es2022 max compat with a >=22 engines floor
    "lib": [],                         // TS7: do NOT specify; defaults to target-derived, and node types come from @types/node
    "module": "nodenext",
    "moduleResolution": "nodenext",    // "node"/"node10" are now hard errors
    "verbatimModuleSyntax": true,      // explicit `import type`; no TS rewrites — required with nodenext
    // strictness (defaults on in TS7 anyway; keep explicit for <7 readers)
    "strict": true,
    "noImplicitOverride": true,
    "noUncheckedIndexedAccess": true,  // matters: workflow YAML maps are stringly
    "exactOptionalPropertyTypes": true,
    "isolatedModules": true,
    "declaration": true,               // exercised via pkgroll; harmless here for editor/`tsc --noEmit`
    "noEmit": true,                    // pkgroll owns emit
    "noUncheckedSideEffectImports": true, // TS6/7 default; keep explicit
    // layout
    "rootDir": "./src",                // REQUIRED: TS7 default changed to "./"
    "types": ["node"],                 // REQUIRED: TS7 default is now []
    "skipLibCheck": true
  },
  "include": ["src", "test"]
}
```

Note on emit: with pkgroll, `tsc` is used for type-check only (`noEmit: true`); `pnpm build` runs `tsc` then `pkgroll`, or you can let pkgroll type-check. Keeping `tsc --noEmit` as a lint step means CI catches type errors before the bundler does.

**package.json skeleton:**

```jsonc
{
  "name": "gh-action-lock-ts",
  "version": "0.1.0",
  "description": "Lockfile-style parsing/validation/merging for GitHub Actions workflows (ports github/actions-lockfile semantics to TypeScript with zero dependencies)",
  "license": "MIT",
  "type": "module",
  "engines": { "node": ">=22" },          // or ">=26.0.0" if truly Node-26-only; see §2 note
  "sideEffects": false,
  "files": ["dist", "schema", "README.md", "LICENSE"],
  "main": "./dist/index.cjs",
  "types": "./dist/index.d.cts",
  "exports": {
    ".": {
      "import": { "types": "./dist/index.d.mts", "default": "./dist/index.mjs" },
      "require": { "types": "./dist/index.d.cts", "default": "./dist/index.cjs" }
    },
    "./schema/lockfile.schema.json": "./schema/lockfile.schema.json",  // if shipping schema
    "./package.json": "./package.json"
  },
  "repository": {
    "type": "git",
    "url": "git+https://github.com/<org>/<repo>.git",
    "directory": "packages/gh-action-lock-ts"   // only if monorepo subfolder
  },
  "keywords": ["github-actions", "lockfile", "workflow", "yaml", "zero-dependencies"],
  "scripts": {
    "build": "tsc --noEmit && pkgroll",
    "test": "node --test",              // picks up **/*.test.ts natively on Node 26 (type stripping)
    "check": "npx @publint",
    "prepublishOnly": "npm run build && npm test && npm run check"
  },
  "devDependencies": {
    "typescript": "^7.0.2",
    "pkgroll": "^2.29.1",
    "@types/node": "^26",
    "@publint": "^0.3"
  }
}
```

**Test runner: `node --test`** (built-in), with `node:test` + `node:assert/strict` imports written as `.ts` — Node 26's default type-stripping executes them with no build step. Add one post-build smoke test (import the built `dist/index.cjs` via `require` and `dist/index.mjs` via `import`) to catch dual-format regressions. CI: create an [Actions `environment:`-scoped publish job](https://docs.npmjs.com/generating-provenance-statements) with `permissions: id-token: write` and `npm publish --provenance`.

## 8. Residual risks / open questions

- **api-extractor / tsup dts lag**: tsup's `--dts` path still rides TS 6.0.3 via api-extractor 7.60.2; we avoid it, but revisit when api-extractor wires the TS 7.1 API.
- **TS7.1 API landmine**: tools importing `typescript` programmatically (not us: pkgroll consumes TS only via CLI/diagnostics-* paths) may behave differently once 7.1 GA replaces side-by-side usage; keep typescript in devDeps pinned within 7.x minor for reproducible builds.
- **Unicode template-literal inference change** in TS7 could affect any literal-type arcana we write over the workflow JSON; keep literal type logic simple or add runtime tests for astral character cases.
- **engines floor** depends on the consuming VS Code extension's minimum Node — confirm with parent before locking `>=22` vs `>=26`.
- tsup 3.x? No — tsup went 8→9 only; fine.
- pkgroll v3 is in beta with a CJS-interop fix we care about ("unwrap default exports from external modules in CommonJS output", v3.0.0-beta.1) — if our CJS output shows interop issues on `require()` of builtins, consider the v3 beta; otherwise 2.29.1 is the tested choice.
