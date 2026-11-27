#!/bin/sh
# commit.sh — git commit with mandatory AI-attribution trailers.
#
# Agents MUST use this instead of bare `git commit`. It appends a proper Git
# trailer block (blank-line separated, at the end) naming the LLM and harness:
#
#   Model: hf:zai-org/GLM-5.3
#   Harness: Pi coding agent 1.6.1
#
# Usage:
#   scripts/commit.sh "<full commit message>" [other git-commit args]
#
#   Example: scripts/commit.sh "$(cat <<'EOF'
#   Subject line
#
#   Body paragraph.
#   EOF
#   )"
#   scripts/commit.sh "$(cat msg.txt)" --amend --no-edit-lookalikes...
#
# The message argument is used verbatim (single-quote it or use a heredoc so
# backticks/dollar signs stay literal); everything after it is passed to
# `git commit` unchanged. We write the message to a file and commit with -F
# (portable to any git version; `git commit --trailer` needs git >= 2.49).
#
# Values: PI_MODEL and `pi --version` by default. Other harnesses override:
#   MODEL="<model>" HARNESS="<harness> <version>" scripts/commit.sh "<msg>"

set -eu

if [ "$#" -lt 1 ]; then
    echo "usage: scripts/commit.sh \"<full commit message>\" [git-commit args...]" >&2
    exit 2
fi

msg_file=$(mktemp) || exit 1
trap 'rm -f "$msg_file"' EXIT

printf '%s' "$1" > "$msg_file"
[ -s "$msg_file" ] || { echo "ERROR: empty commit message" >&2; exit 2; }
# Normalize: strip trailing newlines, then exactly one newline before trailers.
printf '%s' "$(cat "$msg_file")" > "$msg_file" 2>/dev/null || true

model="${MODEL:-${PI_MODEL:-unknown}}"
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

printf '\n\nModel: %s\nHarness: %s\n' "$model" "$harness" >> "$msg_file"

shift
exec git commit -F "$msg_file" "$@"
