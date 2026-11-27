# gh-action-lock-ts

Read, verify, and generate [GitHub Actions workflow dependency
lockfiles](https://docs.github.com/en/actions/concepts/security/workflow-dependency-lockfiles)
(`.github/workflows/actions.lock`) in TypeScript.

- Zero runtime dependencies; Node >= 26.
- Pure, in-memory core: parsing, validation, canonicalization, and deterministic
  serialization operate on strings and typed structs — no `fs`/`net`.
- Format-faithful: follows the authoritative definition in
  [`github/actions-lockfile`](https://github.com/github/actions-lockfile)
  (schema versions `v0.0.1`–`v0.0.3`, written as `v0.0.3`), with resolution
  semantics ported from [`github/gh-actions-lock`](https://github.com/github/gh-actions-lock).
- Consumer-injected transport: all GitHub API access is provided by the caller.

Built as the engine behind the OWASP GitHub Workflow Updater VS Code extension.

## Status

Early development. The lockfile format is in GitHub public preview and may
change; this library tracks schema `v0.0.3`.

## License

MIT — see [LICENSE](LICENSE).
