#!/bin/sh
# check-upstream-refs.sh — tripwire for upstream format drift.
#
# gh-action-lock-ts ports semantics from two upstream sources:
#   github/actions-lockfile  — the lockfile format + parser invariants
#   github/gh-actions-lock   — writer/resolver/verification semantics
#
# research/go/UPSTREAM-PINNED.json records the upstream heads this library
# was last reviewed against (with sources vendored under research/go/).
# This script compares the live upstream heads against the pin and FAILS
# when either moved, meaning the library may need changes.
#
# Gate it in CI (nightly or before releases) or run manually:
#   GH_ACTION_LOCK_UPSTREAM_QUIET=1 npm run check:upstream
#
# Uses git ls-remote (anonymous; no GitHub API quota).
set -eu

cd "$(dirname "$0")/.."
PINNED="research/go/UPSTREAM-PINNED.json"

if [ ! -f "$PINNED" ]; then
    echo "check-upstream: missing $PINNED — vendor the Go references first" >&2
    exit 2
fi

drifted=0
for repo_key in actions-lockfile gh-actions-lock; do
    pinned_head=$(node -e "console.log(require('./$PINNED')['$repo_key'].head)")
    repo=$(node -e "console.log(require('./$PINNED')['$repo_key'].repo)")
    branch=$(node -e "console.log(require('./$PINNED')['$repo_key'].branch)")
    live_head=$(git ls-remote "https://github.com/$repo.git" "refs/heads/$branch" | cut -f1)
    if [ -z "$live_head" ]; then
        echo "check-upstream: could not reach $repo (network?)" >&2
        exit 2
    fi
    if [ "$pinned_head" != "$live_head" ]; then
        drifted=1
        echo "check-upstream: DRIFT — $repo moved: pinned $pinned_head, upstream now $live_head" >&2
        echo "  the ported semantics may be stale. Steps:" >&2
        echo "  1. re-vendor the sources (research/go/), review the diff since $pinned_head" >&2
        echo "  2. update library semantics + tests if the format or behavior changed" >&2
        echo "  3. update $PINNED (scripts/check-upstream-refs.sh prints the new heads)" >&2
    fi
done

if [ "$drifted" -eq 0 ]; then
    echo "check-upstream: upstreams match the pinned heads — library is in sync"
fi
exit "$drifted"
