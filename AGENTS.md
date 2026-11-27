# AGENTS.md — gh-action-lock-ts

TypeScript library that reads, verifies, and generates GitHub Actions workflow
dependency lockfiles (`.github/workflows/actions.lock`), per the official
format defined in [`github/actions-lockfile`](https://github.com/github/actions-lockfile)
(schema `v0.0.1`–`v0.0.3`). It is consumed by the OWASP GitHub Workflow Updater
VS Code extension and must package cleanly into a bundled extension host.

## Ground rules

1. **Zero runtime dependencies.** Runtime `dependencies` in `package.json` must
   stay empty (or require explicit owner approval per added dep). DevDependencies
   don't count. Lean on the Node 26 standard library first.
2. **Node >= 26, latest TypeScript.** This is a new project; do not write
   compatibility shims for older Node/TS. `engines.node` is `>=26`.
   Tests are plain `.ts` files run directly by `node --test` (Node's built-in
   type-stripping) — no test framework dependency.
3. **Erasable TypeScript syntax only** in `src/` (no `enum`, no namespaces, no
   parameter properties): the same files must run under type stripping.
4. **Pure core, injected I/O.** Parsing, validation, canonicalization, and
   serialization are pure functions on strings + typed structs. All network
   (GitHub API) and filesystem access happens behind interfaces the *consumer*
   injects; the library never imports `net`/`fs` in its core modules.
5. **Determinism.** Serializing an unchanged parsed lockfile must be
   byte-identical; no timestamps, no locale/date-dependent output, sorted keys.
6. **Port, don't invent.** Semantics follow the MIT-licensed reference sources:
   `github/actions-lockfile` (format + parser invariants) and
   `github/gh-actions-lock` (resolution/serialization). Cite source files in
   doc comments when porting logic. Research notes live in `research/`.

## Workflow

- `npm run check` — type-check + tests, must pass before every commit.
- `npm run build` — compile to `dist/` (ESM + `.d.ts`).
- Tests: `node --test test/` — keep them offline; mock the GitHub transport.

## Commit policy — AI attribution (mandatory)

Every commit produced with AI assistance MUST end with trailers naming the
**model** and the **harness (with version)** used, modeled on
[vigilo's convention](https://github.com/certeu/vigilo/commit/1186c9163cbb9f3e04d9694289f33e731ce77117)
but including the harness version:

```
[normal subject + body]

Model: hf:zai-org/GLM-5.3
Harness: Pi coding agent 1.6.1
```

**Do not call `git commit` directly.** Always commit via the wrapper, which
appends the trailers automatically:

```sh
npm run check
npm run commit -- -m "Subject line" -m "Body paragraphs"
```

`scripts/commit.sh` reads `PI_MODEL` and gets the harness version from
`pi --version`. When running under a different harness, provide explicit
overrides and never drop the trailers:

```sh
MODEL="<arch>:<org>/<model>" HARNESS="<harness name> <version>" \
    npm run commit -- -m "Subject"
```

If the model or harness cannot be determined, use `Model: unknown` /
`Harness: unknown` — omitting the trailer block entirely is never acceptable.
The trailers are proper Git trailers (`git interpret-trailers` compatible);
do not hand-type them into the body as free text.
