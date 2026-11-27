# YAML strategy for `gh-action-lock-ts` — research notes & recommendation

Date: 2026-11-27. All registry/tarball numbers measured today (not estimated).
Fetch health: a mid-run network blip affected a few curl calls; every
source was re-fetched and returned HTTP 200 (eemeli/yaml API, state_marshal.go, state.go, Cargo.toml of zizmorcore/zizmor, js-yaml registry
metadata) before this report was finalized.

## TL;DR recommendation

**Option (a): depend on `yaml` (eemeli/yaml) v2.x.** It is a genuine
zero-dependency ISC-licensed package, the smallest credible full-YAML parser
available for JS, its API covers every byte-match requirement of the `gh
actions-lock` writer (verified empirically below), and it *already* satisfies
the JSON-Schema requirement to reject duplicate map keys (`parseDocument`
reports `DUPLICATE_KEY` errors by default — matching the schema's constraint).
Hand-rolling must accept ANY YAML a user hand-edits a lockfile into (flow
sequences, tabs-free indentation rules, anchors/aliases, multi-line scalars,
YAML 1.1 bool/OCT ambiguity by schema version…) — a much larger compatibility
+ security surface than writing, which only needs the deterministic subset.
Vendoring buys nothing: the tarball is already zero-dep, so a vendored copy is
the same bytes with worse upgrade/supply-chain auditing.

## 1. Verified facts about the producer (github/gh-actions-lock)

Local file checks against `main` (commit state as of 2026-11; repo pushed
2026-11-26):

- `internal/lockfile/state_marshal.go` — `marshalDeterministic()` builds a
  `yaml.Node` tree and calls `yaml.Marshal(doc)` (gopkg.in/yaml.v3 v3.0.1,
  plus indirect go.yaml.in/yaml/v3 v3.0.5 per `go.mod`). Key lines:
  - `quotedScalar()` (lines ~106-110): user-supplied values use
    `Style: yaml.SingleQuotedStyle`.
  - `plainScalar()` / `addIntField()` (lines ~102-123): hardcoded field names
    (`version`, `workflows`, `dependencies`, `ref`, `commit`, `owner_id`,
    `repo_id`, `uses`) and IDs stay plain; ints are tagged `!!int`.
  - Keys are `sort.Strings`-sorted (line ~30 ff.) → byte-stable.
  - The doc comment (lines 11-19) states exactly why single-quoting exists:
    pin keys carry `@`/colons, tags can look like floats, refs can collide
    with YAML 1.1 booleans (`y`, `no`, `on`, `off`).
- `internal/lockfile/state.go:27-29` — a fixed 3-line `#` comment header
  (`# This file is machine-generated...`, `# Do not edit...`,
  `# Docs: https://gh.io/actions-lockfile`) is prepended to every write;
  the YAML body follows immediately.
- Sample (`github/gh-actions-lock`'s own `.github/workflows/actions.lock`):
  4-space indent, block style, sequences as `key:\n    - 'item'` (dash at
  parent indent + 4), single-quoted user strings, plain ints, e.g.
  `owner_id: 44036562`.
- Reader-side parity note: `internal/lockfile/state.go:80-84` — the Go reader
  (`yaml.Unmarshal` into `yaml.Node`) **tolerates duplicate keys**
  ("first line wins"). So the JSON-Schema "reject duplicates" requirement is
  strictly sharper than the producer's own reader. Confirm with the parent
  whether reader should (a) reject (schema-conformant + free with `yaml`
  npm), or (b) first-wins (byte parity with CLI behavior). Default of
  `YAML.parseDocument` = reject, which matches the schemas as described.

## 2. Verified facts about `yaml` npm (eemeli/yaml v2.9.1)

From `https://registry.npmjs.org/yaml/latest` and the tarball
(`yaml-2.9.1.tgz`):

- **Zero-dep**: no `dependencies`/`peerDependencies` in package.json.
- **License**: ISC. **Maintained**: actively pushed 2026-09; 1.7k stars.
- **Packaging**: dual CJS (`main: ./dist/index.js`) + ESM-friendly tree of
  rollup-built ES modules under `dist/`; `exports` map with dedicated
  browser build (`browser: { "./dist/index.js": "./browser/index.js", ... }`)
  and `./util` subpath. Types included (`dist/index.d.ts`). CLI bin `yaml`.
- **Bundle size** (measured from the actual tarball):
  - tarball: **112,114 bytes** (109 KiB), 233 files, unpacked **686,297 B**.
  - Node `dist/` JS (what a bundler would tree-shake from): **293,089 B raw
    → 61,111 B gzipped** (all `.js` concatenated).
  - Browser build: **280,278 B raw → 58,976 B gzipped**.
  - With tree-shaking (Parser/Document API only, no CLI/test-events/schema
    extensions), gzip footprint lands roughly in the 45–60 KB range;
    treat **~60 KB gzip** as the honest shipping number for full API. This is
    the file the consuming VS Code extension *already* has at
    `package.json:121 (`"yaml": "^2.9.0"`)` in this repo, so it's marginal
    there; it only matters for standalone/library reuse.
- **Writer features (empirically verified today, node 22 + yaml@2.9.1)**:
  - Per-scalar style: `item.value.style = 'QUOTE_SINGLE'` (Scalar constants
    are the strings `'PLAIN' | 'QUOTE_SINGLE' | 'QUOTE_DOUBLE' |
    'BLOCK_LITERAL' | 'BLOCK_FOLDED'`) produces `'v1.2.3'`,
    `'a''b'`-style escaping — the exact Go single-quote behavior.
  - Types must be the UPPERCASE constant strings: `defaultStringType:
    'QUOTE_SINGLE'` works; `'single-quoted'` throws
    (`stringifyString.js:333 "Unsupported default string type"`).
    `defaultKeyType: 'PLAIN'` keeps the hardcoded field names unquoted.
  - `indent: 4` + `lineWidth: 0` verified: a 200-char plain scalar stays on
    **one line** (`lineWidth: 0` disables folding in this package — unlike
    the numeric default 80). Sequences nest at parent+4 exactly like yaml.v3
    block output.
  - **Duplicate keys**: `YAML.parseDocument('a: 1\na: 2')` produces
    `errors[0].code === 'DUPLICATE_KEY'` ("Map keys must be unique at line
    2...") by default; `YAML.parse(...)` (toJS path) throws on the error and
    never silently last-wins. This directly satisfies the JSON-Schema
    constraint — no extra validation loop needed.
  - **Anchors/aliases**: parsed and resolved (`a: &x {k: 1}` → toJS
    resolves; re-stringifying a parsed doc preserves `&x`/`*x`). Anchored
    hand-edits won't crash the reader.
- Security posture: the package has a documented hardening story (safe
  defaults, `Document` accessors, supports `schema: 'core'`/`'json'` and
  version-pinned schemas), and no known unresolved advisories at time of
  writing; still, a full YAML parser is a bigger attack surface than a
  subset parser — acceptable given the file is repo-authored and we control
  size limits ourselves.

## 3. Hand-rolled subset parser — spec risks that mandate reading real YAML

The reader must accept whatever a user's edited lockfile contains, per the
v0.0.1–v0.0.3 JSON Schemas; YAML is full-YAML regardless of how the producer
writes. Hand-rolling puts these on us:

- **YAML 1.1 vs 1.2 booleans**: 1.1 core treats `y|Y|yes|on|n|no|off` as
  bools; 1.2 core does not (`y`,`on`,`off` are strings; only `true/false`
  parse as bools; note 1.2's JSON-ish regexp is partitioned by commas vs
  1.1's). Refs on a lockfile CAN be `v2` looks fine but a tag `no` or `on`
  parses as `false`/`true` under a naive 1.1 reader. Cited: YAML 1.2.2 spec
  §10.2 core schema (yaml.org/spec/1.2.2/#102-core-schema) vs YAML 1.1
  working draft 2004-12-05 bool table. This is exactly the failure the Go
  CLI's single-quote-everything-user-supplied policy exists to prevent —
  the npm `yaml` package defaults to YAML-1.2 core resolution, so `"y"`
  and `"on"` come back as strings.
- **Integers**: 1.2 core allows `0o777` (octal, `511`) and `0x1f` (31);
  1.1 allowed `0777` (octal 511). Verified on yaml@2.9.1 core schema:
  `0777 → 777` (decimal-as-written, not octal), `0o777 → 511`,
  0x1f → 31. A hand parser must decide per-schema-version; refs already
  avoid this because they're single-quoted — but comment-only or
  hand-written messages would not.
- **Tabs**: YAML forbids tab in indentation (though a tab may appear within
  plain-scalar content after a space, and in flow context alignment is
  ignored); a handLexer must enforce that rule or diverge from real YAML
  (1.2.2 §7.3 "Indentation characters" + commonmark of `b-l-folded`
  productions; gopkg.in/yaml.v3 rejects tab-indent).
- **Single-quoted style**: only escape is `''` (doubling); no `\u` or
  `\\` escapes exist in single-quoted style (those are double-quoted only),
  and line-folding applies inside single-quoted multis. Verified
  empirically; cites 1.2.2 §7.3.2-7.3.3 & 8.1.5.
- Combined with flow sequences `[a, b]`, inline maps, anchors/aliases,
  merge keys (`<<`), `? explicit keys`, block/literal scalars (`|`, `>`),
  multi-line flow collection indent rules, `\u{...}` in double-quoted...
  the subset is small to WRITE for but large to READ for. (No need to
  speculate — we want to read everything a user might produce.)

## 4. Alternatives examined (real, 2026-state)

- **js-yaml (nodeca/js-yaml)**: `js-yaml@5.5.0` latest, MIT, 6.6k stars,
  pushed 2026-10 — alive-but-slow-moving. **Not zero-dep**: it depends on
  `argparse@^3.0.3`. Unpacked size **1,626,579 B** — >2× the `yaml` package's
  raw dist tree. No first-class duplicate-key error codes like
  `DUPLICATE_KEY`, no compact Document/Scalar style API for per-key
  quoting. Loses on every axis vs `yaml`.
- **zizmor (Rust)**: now `zizmorcore/zizmor` (moved from woodruffw; 7.2k stars, still active 2026-11). The reference "adversarial YAML" tool does NOT
  hand-roll; its `Cargo.toml` pulls `yaml_serde` (v0.10, the maintained
  unsafe-libyaml fork), plus `tree-sitter-yaml` 0.7.2 for queries and its own `crates/yamlpatch`+`crates/yamlpath` for surgical
  edits. Precedent: security tooling uses battle-tested full parsers and a
  *separate small edit layer* — exactly the pattern we'd get with a
  `Document`/Scalar-style library (`yaml` npm) plus our own thin
  deterministic-emit layer over its AST.
- No credible minimal JS YAML-subset parser suitable for vendoring was
  found (`yaml-parse` etc. are toys/unmaintained; not worth citing).
  Vendoring eemeli's `yaml` itself is possible (ISC license permits) but
  pure downside: zero deps already; a vendored copy just loses npm audit /
  dependabot and `npm ls` traceability.

## 5. Decision matrix

| Criterion | (a) dependency `yaml` npm | (b) hand-rolled subset | (c) vendored copy |
|---|---|---|---|
| Read user-edited YAML (any schema-valid shape) | Full YAML 1.2 core; anchors, flow, block scalars, dup-key errors all free | Must re-derive tab rules, anchors, folding, 1.1/1.2 int/bool ambiguity yourself — realistic security & correctness risk | Same as (a) |
| Reject duplicate keys (JSON Schema req) | Built in (`DUPLICATE_KEY` via `parseDocument` errors) — verified | DIY; easy to miss (Go's reader is first-wins, schemas say reject — subtle conflicting signals) | Same as (a) |
| Byte-match writer to CLI output | Yes — verified: `Scalar style='QUOTE_SINGLE'` on user values, `defaultKeyType:'PLAIN'`, `indent:4`, `lineWidth:0`, manually sorted key order, prepend header | Trivially controllable (it's your own emitter) | Same as (a) |
| Size/marginal cost | tarball 112 KB; node dist ~61 KB gz (~280-293 KB raw); **already shipped by the consuming extension** (`package.json:121`) | ~10–20 KB custom code — the only real win | Same bytes as (a), no audit trail |
| Maintenance / supply chain | Single zero-dep dep, active 2026, ISC | All on us; every future YAML edge-case is a bug ticket | Frozen; you own CVE patching |
| Risk going wrong | Mis-tuned stringify options → byte drift (mitigated with byte-parity golden tests; see below) | Reader gaps on adversarial/edge-case inputs; YAML spec is famously subtle | Drift from upstream fixes |

**Decision: (a) depend on `yaml`.** The only strong argument for (b) is
library purity ("zero-runtime-dep"), but the consuming extension already
bundles `yaml`, and a correct full-YAML *reader* is a well-known rabbit hole
(YAML 1.1 bools, tab edge cases, anchors/merge keys) that directly threatens
the "accept ANY lockfile-valid YAML" requirement. Reject (b). Reject (c)
because (a) is already zero-dep — vendoring inherits all risk and removes
upgrade path.

## 6. Byte-match writer recipe (with `yaml` npm)

1. **Header**: emit the fixed 3-line comment verbatim
   (`internal/lockfile/state.go:27–29`), then `\n`, then the YAML body —
   do NOT use doc directives/comments API for these lines (byte-exactness
   simpler as a raw prefix).
2. **Body**: build `new YAML.Document()`; set `doc.contents` via
   `doc.createNode(structuredInput)`. Then walk the top-level map and, for
   every user-supplied scalar (version value, workflow path keys, `uses`
   pin keys/values, `ref`, `commit`), set `scalar.style = Scalar.QUOTE_SINGLE`
   (symbol string `'QUOTE_SINGLE'`; import: `import { Scalar } from 'yaml'`).
   Keep ints (`owner_id`, `repo_id`) as JS numbers → emitted plain (`42`).
   Use UPPERCASE constant strings only; lowercase causes a throw
   (`stringifyString.js:333`).
3. **Options**: `doc.toString({ indent: 4, lineWidth: 0, defaultKeyType:
   'PLAIN', defaultStringType: 'QUOTE_SINGLE' })` — this makes every
   remaining scalar single-quoted by default (matches CLI's
   "single-quote user-supplied, plain for hardcoded schema field names" rule),
   disables line folding entirely, and indents 4 (verified: 200-char scalar
   stays 1 line; sequences emit `key:\n    - 'v'` exactly like yaml.v3 block
   style).
   - Note: `defaultKeyType` must stay `'PLAIN'` so `version`, `ref`, etc.
     keys stay unquoted (CLI hardcodes these as plain, only VALUES are
     single-quoted except the map keys that carry user-supplied pin strings
     — those are wrapped as `Scalar` with `QUOTE_SINGLE` handed in
     explicitly when constructing the pair, since `createNode` on a plain
     object can't distinguish "user-supplied key needing quotes" vs
     "schema-constant key" without that hint).
4. **Key ordering**: sort keys exactly as `state_marshal.go` does
   (`sort.Strings` on workflow paths and dependency pin keys) before
   inserting pairs; `yaml` npm preserves insertion order (it does not
   auto-sort).
5. **Parity safety net**: keep golden files (e.g. pin the upstream repo's
   own `.github/workflows/actions.lock`) and byte-compare against re-emitted
   output in CI, so any upstream emitter change (they pin the Go module
   version; sources indicate go.mod pins gopkg.in/yaml.v3 v3.0.1) surfaces
   immediately.
6. **Divergence risk to watch**: Go's yaml.v3 emitter (unlike
   `yaml` npm) defaults to best-width ~80 folding but does not fold
   when folding isn't possible (no spaces to break at). If any
   workflow filename/pin key were ever to contain a space or get near
   80 chars, the two writers WOULD diverge (Go may wrap, we won't). Today
   no real-world ref/path contains spaces (verified in the sample file);
   parity tests should add that as a documented assumption, and raise a
   warning if a lockfile input ever violates it.
7. **Reader**: use `YAML.parseDocument(raw, { schema: 'core' })`, then check
   `doc.errors` (rejects duplicates with `code === 'DUPLICATE_KEY'`, plus
   syntax errors, before `toJS()`); this matches the JSON Schemas'
   "reject duplicate keys" while still accepting any hand-edited YAML the
   schemas permit (anchors resolvable, real core-schema resolution).

## Open question for parent / subsequent follow-up

Need explicit decision: reader duplicate-key policy should be **reject**
(matching JSON Schemas) not **first-wins** (matching Go CLI's
reader at `internal/lockfile/state.go:80-84`). This report assumes
"reject" per the schemas as stated in the task.
