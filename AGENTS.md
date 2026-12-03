# AGENTS.md — gh-action-lock-ts

TypeScript library that reads, verifies, and generates GitHub Actions workflow
dependency lockfiles (`.github/workflows/actions.lock`), per the official
format defined in [`github/actions-lockfile`](https://github.com/github/actions-lockfile)
(schema `v0.0.1`–`v0.0.3`). It is consumed by the OWASP GitHub Workflow Updater
VS Code extension and must package cleanly into a bundled extension host.

## Ground rules

1. **Minimal dependencies — don't reinvent.** Prefer the Node 26 standard library,
   then small, well-maintained, permissively licensed packages when using one
   beats writing the logic ourselves (a full YAML parser is exactly this).
   Adding a runtime dependency requires a one-line justification in the commit
   (what it replaces, why hand-rolling is worse). devDependencies have no
   such bar. Current runtime deps: `yaml` (YAML read/write; correct full-YAML
   reading is a known rabbit hole — YAML 1.1/1.2 bools, anchors, tabs — and
   the extension consuming this library already bundles it).
2. **Node >= 22, latest TypeScript.** `engines.node` is `>=22` (the published
   library must load in a VS Code extension host, which currently runs
   Node 22); develop and test on Node 26.x. Tests are plain `node:test`
   `.ts` files run directly by `node --test` (Node's built-in type-stripping;
   on by default since Node 22.18) — `node:test` is a real tool, not a
   hand-rolled one; it matches the consuming extension's test idiom.
3. **Erasable TypeScript syntax only** in code executed without a separate
   build (tests): no `enum`, no namespaces, no parameter properties.
   `src/` follows this too unless `tsc` must emit it.
4. **Pure core, injected I/O.** Parsing, validation, canonicalization, and
   serialization are pure functions on strings + typed structs (`bytes in,
   bytes out`, like `github/actions-lockfile`). All network (GitHub API)
   and filesystem access happens behind exported interfaces (`GitHubClient`,
   optional defaults using global `fetch`); core modules never import
   `node:fs`/`node:net`. Read layer never writes; serialization is the only
   write-side API.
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
builds the full message (subject, blank line, body, blank line, trailer block)
into a temp file and commits with `git commit -F` — portable to any git
version (`git commit --trailer` needs git >= 2.49) and a single source of
truth for the format. **Pass the whole commit message as one argument**,
single-quoted or via a quoted heredoc so backticks/dollars stay literal:

```sh
npm run check
./scripts/commit.sh "$(cat <<'EOF'
Subject line

Body paragraphs; backticks `npm test` and $VARS stay literal inside the heredoc.
EOF
)"
# extra git-commit args (paths, --amend, …) go after the message argument
```

`scripts/commit.sh` reads `PI_MODEL` and gets the harness version from
`pi --version`. When running under a different harness, provide explicit
overrides and never drop the trailers:

```sh
MODEL="<arch>:<org>/<model>" HARNESS="<harness name> <version>" \
    ./scripts/commit.sh "<message>"
```

Every AI-assisted pull request MUST also repeat the exact `Model:` and
`Harness:` lines as the final paragraph of its PR description. This applies to
single-commit PRs too: GitHub's default squash-merge body is built from the PR
description, so including both lines there carries them into the PR merge
commit. Keep the PR description synchronized when amending or replacing the
commit; do not substitute different values or wrap the trailer lines in code
formatting.

If the model or harness cannot be determined, use `Model: unknown` /
`Harness: unknown` — omitting either trailer from the commit or PR description
is never acceptable. The commit trailers are proper Git trailers
(`git interpret-trailers` compatible); do not hand-type them into the commit
body as free text.

## Git history — preserve published commits (mandatory)

Bots MUST NOT force-push (`--force` or `--force-with-lease`) or bypass that
rule by deleting and recreating a remote branch. Once a commit has been pushed,
do not amend, rebase, reset, or otherwise rewrite it to hide intermediate work
or make a PR remain an artificial single commit.

Use focused ordinary commits and non-force pushes so reviewers can inspect what
changed in every commit, including corrections made during development. When
the target branch advances, merge it into the PR branch and resolve conflicts
in a visible merge commit rather than rewriting published history. The PR's
commit history is an intentional review artifact, not something to clean up
with a force-push.
