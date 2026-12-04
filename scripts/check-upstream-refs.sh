#!/bin/sh
# check-upstream-refs.sh — tripwire for upstream format drift.
#
# gh-action-lock-ts ports semantics from two upstream sources:
#   github/actions-lockfile  — the lockfile format + parser invariants
#   github/gh-actions-lock   — writer/resolver/verification semantics
#
# research/go/UPSTREAM-PINNED.json records the upstream heads this library
# was last reviewed against (with sources vendored under research/go/).
#
# When an upstream moves, the script classifies the files changed since the
# pinned head (GitHub compare API via gh) against that repo's ignorePaths
# list: entries ending in "/" ignore a whole directory, other entries are
# exact file names. Changes to files the library ports semantics from FAIL
# the check; routine churn only (docs, CI workflows, release tooling,
# transport plumbing) downgrades to a warning until the pin is conveniently
# advanced. Unclassifiable movement (no gh, API failure, rewritten history)
# fails closed — review is always the safe answer.
#
# Gate it in CI (nightly or before releases) or run manually:
#   GH_ACTION_LOCK_UPSTREAM_QUIET=1 npm run check:upstream
#   UPSTREAM_PINNED_JSON=path/to/pins.json npm run check:upstream   (testing)
#
# Heads are read with git ls-remote (anonymous; no GitHub API quota). The
# compare API is called only when a head actually moved.
set -eu

cd "$(dirname "$0")/.."
PINNED="${UPSTREAM_PINNED_JSON:-research/go/UPSTREAM-PINNED.json}"

if [ ! -f "$PINNED" ]; then
    echo "check-upstream: missing $PINNED — vendor the Go references first" >&2
    exit 2
fi

drifted=0
for repo_key in actions-lockfile gh-actions-lock; do
    pinned_head=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$PINNED','utf8'))['$repo_key'].head)" -- "$PINNED")
    repo=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$PINNED','utf8'))['$repo_key'].repo)" -- "$PINNED")
    branch=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$PINNED','utf8'))['$repo_key'].branch)" -- "$PINNED")
    live_head=$(git ls-remote "https://github.com/$repo.git" "refs/heads/$branch" | cut -f1)
    if [ -z "$live_head" ]; then
        echo "check-upstream: could not reach $repo (network?)" >&2
        exit 2
    fi
    if [ "$pinned_head" = "$live_head" ]; then
        continue
    fi

    # Head moved: classify the diff since the pin.
    if ! command -v gh >/dev/null 2>&1; then
        echo "check-upstream: DRIFT — $repo moved: pinned $pinned_head, upstream now $live_head" >&2
        echo "  cannot classify the diff without the gh CLI; review the diff manually" >&2
        drifted=1
        continue
    fi
    compare_json=$(mktemp)
    if ! gh api "repos/$repo/compare/$pinned_head...$live_head" >"$compare_json" 2>/dev/null; then
        rm -f "$compare_json"
        echo "check-upstream: DRIFT — $repo moved: pinned $pinned_head, upstream now $live_head" >&2
        echo "  compare API failed; review the diff manually" >&2
        drifted=1
        continue
    fi
    comparison=$(node - "$compare_json" <<'EOF'
const fs = require("fs");
const j = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
console.log("status=" + j.status);
console.log("behind_by=" + j.behind_by);
console.log("file_count=" + (j.files ? j.files.length : 0));
for (const f of j.files ?? []) console.log("file=" + f.filename);
EOF
)
    rm -f "$compare_json"
    status=$(printf '%s\n' "$comparison" | sed -n 's/^status=//p')
    behind=$(printf '%s\n' "$comparison" | sed -n 's/^behind_by=//p')
    file_count=$(printf '%s\n' "$comparison" | sed -n 's/^file_count=//p')
    files=$(printf '%s\n' "$comparison" | sed -n 's/^file=//p')

    if [ "$status" != "ahead" ] || [ "$behind" != "0" ] || [ "$file_count" = "0" ]; then
        echo "check-upstream: DRIFT — $repo history not a clean fast-forward" >&2
        echo "  (status=$status behind=$behind files=$file_count): pinned $pinned_head," >&2
        echo "  upstream now $live_head — history was likely rewritten; review manually" >&2
        echo "  rather than trusting this pin" >&2
        drifted=1
        continue
    fi

    ignore_json=$(node -e "console.log(JSON.stringify(JSON.parse(require('fs').readFileSync('$PINNED','utf8'))['$repo_key'].ignorePaths || []))" -- "$PINNED")
    watched=$(node scripts/upstream-paths.mjs "$ignore_json" $files | sed -n 's/^WATCHED //p')

    if [ -n "$watched" ]; then
        drifted=1
        [ -n "${GITHUB_ACTIONS:-}" ] && echo "::error::$repo moved and touched files the library ports semantics from — see job log"
        echo "check-upstream: DRIFT — $repo moved: pinned $pinned_head, upstream now $live_head" >&2
        echo "  watched files changed (ported semantics may be stale):" >&2
        printf '%s\n' "$watched" | sed 's/^/    /' >&2
        echo "  Steps:" >&2
        echo "  1. re-vendor the sources (research/go/), review the diff since $pinned_head" >&2
        echo "  2. update library semantics + tests if the format or behavior changed" >&2
        echo "  3. advance the head in $PINNED and re-vendor" >&2
    else
        echo "check-upstream: note — $repo moved ($live_head) but only ignored churn changed" >&2
        echo "  advance the pinned head in routine maintenance when convenient:" >&2
        echo "  \"$repo_key\".head = $live_head in $PINNED" >&2
        [ -n "${GITHUB_ACTIONS:-}" ] && echo "::warning::$repo moved; only ignored churn changed — advance the pinned head when convenient"
    fi
done

if [ "$drifted" -eq 0 ]; then
    echo "check-upstream: no drift on watched paths — library ported semantics are current"
fi
exit "$drifted"
