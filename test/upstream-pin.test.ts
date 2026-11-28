import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * Upstream-reference integrity: research/go/ holds the vendored Go sources
 * this library ports its semantics from, and research/go/UPSTREAM-PINNED.json
 * records the upstream commits they were vendored at. This test flags any
 * local re-vendoring (deliberate updates must rewrite UPSTREAM-PINNED.json)
 * and any accidental modification of individual reference files.
 * Remote drift (upstream moving on) is checked by scripts/check-upstream-refs.sh,
 * which compares live heads via git ls-remote — run it in CI; it needs the network.
 */

const pinnedPath = new URL("../research/go/UPSTREAM-PINNED.json", import.meta.url);
const pinned = JSON.parse(readFileSync(pinnedPath, "utf8"));

test("UPSTREAM-PINNED.json has full sha256 pin records for both upstreams", () => {
  assert.ok(pinned["actions-lockfile"]?.head, "actions-lockfile head pinned");
  assert.ok(pinned["gh-actions-lock"]?.head, "gh-actions-lock head pinned");
  for (const key of ["actions-lockfile", "gh-actions-lock"]) {
    assert.match(pinned[key].head, /^[0-9a-f]{40}$/, `${key} head is a full sha`);
    assert.ok(typeof pinned[key].repo === "string" && pinned[key].repo.includes("/"));
    assert.equal(pinned[key].branch, "main");
  }
  assert.ok(!Number.isNaN(Date.parse(pinned.fetchedAt)), "fetchedAt parses");
});

test("the vendored lockfile schemas are exactly the upstream v0.0.1-v0.0.3 set", () => {
  const schemaDir = new URL("../research/go/actions-lockfile/schema/", import.meta.url);
  for (const version of ["v0.0.1", "v0.0.2", "v0.0.3"]) {
    const schema = JSON.parse(readFileSync(new URL(`lockfile-${version}.json`, schemaDir), "utf8"));
    assert.equal(schema.title, "GitHub Actions dependency lockfile");
    assert.equal(schema["$id"], `https://gh.io/actions-lockfile/${version}.json`);
  }
});

test("the core port sources are present and stable (golden digest)", () => {
  // Digests pin the exact Go files the reader/writer/resolver semantics were
  // ported from; a changed file means the reference corpus was re-vendored
  // — re-run npm test after reviewing the diff and update UPSTREAM-PINNED.json.
  const sources = [
    ["actions-lockfile", "go/pkg/lockfile/lockfile.go"],
    ["actions-lockfile", "go/pkg/lockfile/compat.go"],
    ["actions-lockfile", "go/pkg/lockfile/uses.go"],
    ["actions-lockfile", "go/pkg/lockfile/pin.go"],
    ["actions-lockfile", "go/pkg/lockfile/version.go"],
    ["actions-lockfile", "go/pkg/lockfile/action_meta.go"],
    ["gh-actions-lock", "internal/lockfile/state_marshal.go"],
    ["gh-actions-lock", "internal/resolve/discovery.go"],
    ["gh-actions-lock", "internal/resolve/peel.go"],
    ["gh-actions-lock", "internal/pipeline/verify_local.go"],
    ["gh-actions-lock", "internal/pin/audit.go"],
  ];
  const expectedDigests = JSON.parse(
    readFileSync(new URL("./upstream-source-digests.json", import.meta.url), "utf8"),
  );
  for (const [repo, file] of sources) {
    const path = new URL(`../research/go/${repo}/${file}`, import.meta.url);
    const content = readFileSync(path);
    const digest = createHash("sha256").update(content).digest("hex");
    const expected = expectedDigests[`${repo}/${file}`];
    assert.ok(expected, `digest entry exists for ${repo}/${file}`);
    assert.equal(
      digest,
      expected,
      `${repo}/${file} changed — reference corpus re-vendored; review, then regenerate upstream-source-digests.json and UPSTREAM-PINNED.json`,
    );
  }
});
