#!/bin/sh
# commit.sh — git commit with mandatory AI-attribution trailers.
#
# Usage (agents MUST use this instead of bare `git commit`):
#   npm run commit -- -m "Subject" [-m "Body"] [other git-commit args]
#
# Appends trailers naming the LLM and harness that produced the commit, per
# the policy in AGENTS.md (modeled on certeù/vigilo, extended with versions):
#
#   Model: hf:zai-org/GLM-5.3
#   Harness: Pi coding agent 1.6.1
#
# Values are taken from the environment (PI_MODEL, PI_VERSION) with
# `pi --version` as a fallback. Other harnesses: set MODEL= and HARNESS=
# environment overrides (e.g. `HARNESS="Claude Code 2.1.0" MODEL=... `).

set -eu

model="${MODEL:-${PI_MODEL:-unknown}}"
if [ -z "$model" ]; then model="unknown"; fi

harness="${HARNESS:-}"
if [ -z "$harness" ]; then
    pi_version=""
    if [ -n "${PI_VERSION:-}" ]; then
        pi_version="$PI_VERSION"
    elif command -v pi >/dev/null 2>&1; then
        pi_version="$(pi --version 2>/dev/null || true)"
    fi
    harness="Pi coding agent${pi_version:+ $pi_version}"
fi

exec git commit "$@" \
    --trailer="Model: $model" \
    --trailer="Harness: $harness"
