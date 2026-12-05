import { equal, deepEqual, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { classifyFiles, isIgnoredPath } from "../scripts/upstream-paths.mjs";

const pinned = JSON.parse(
  readFileSync(new URL("../research/go/UPSTREAM-PINNED.json", import.meta.url), "utf8"),
) as { [key: string]: { ignorePaths?: string[] } };

const ghalIgnore = pinned["gh-actions-lock"].ignorePaths ?? [];
const alIgnore = pinned["actions-lockfile"].ignorePaths ?? [];

test("ignore entries are classifyable: strings, directories trailing-slash", () => {
  for (const ignore of [ghalIgnore, alIgnore].values()) {
    for (const entry of ignore) {
      equal(typeof entry, "string");
      equal(entry, entry.trim());
    }
  }
});

test("directory entries ignore every descendant; nothing else", () => {
  const ignore = ["docs/"];
  ok(isIgnoredPath("docs/troubleshooting.md", ignore));
  ok(isIgnoredPath("docs/a/b/c.go", ignore));
  equal(isIgnoredPath("docs", ignore), false); // the bare dir name is a file path, not a file
  equal(isIgnoredPath("docs-x/a.md", ignore), false);
});

test("exact-file entries match whole names only", () => {
  const ignore = ["internal/ghapi/client.go"];
  ok(isIgnoredPath("internal/ghapi/client.go", ignore));
  equal(isIgnoredPath("internal/ghapi/client.go.bak", ignore), false);
  equal(isIgnoredPath("sub/internal/ghapi/client.go", ignore), false);
});

test("unknown paths default to watched (fail closed)", () => {
  const { watched } = classifyFiles(
    ["cmd/gh-actions-lock/run.go", "brand/new/thing.go", "Makefile"],
    ["Makefile"],
  );
  deepEqual(watched, ["cmd/gh-actions-lock/run.go", "brand/new/thing.go"]);
});

test("empty ignore lists watch everything", () => {
  const { ignored, watched } = classifyFiles(["README.md"], []);
  deepEqual(ignored, []);
  deepEqual(watched, ["README.md"]);
});

// The 2026-12-04 drift that motivated the classifier: gh-actions-lock moved
// three commits, all GitHub-Action-side infrastructure. This must stay a
// soft "ignored churn" result forever, not a nightly CI failure.
test("2026-12-04 gh-actions-lock drift classifies as ignored churn", () => {
  const changed = [
    "README.md",
    "internal/ghapi/client.go",
    "internal/ghapi/retry.go",
    "internal/ghapi/unixsocket_test.go",
    "verify/lib.mjs",
    "verify/lib.test.mjs",
  ];
  const { ignored, watched } = classifyFiles(changed, ghalIgnore);
  deepEqual(watched, []);
  deepEqual(ignored, changed);
});

test("gh-api refname semantics remain watched", () => {
  const { watched } = classifyFiles(["internal/ghapi/refname.go"], ghalIgnore);
  deepEqual(watched, ["internal/ghapi/refname.go"]);
});

test("gh-actions-lock resolver and writer files remain watched", () => {
  const changed = [
    "cmd/gh-actions-lock/run.go",
    "cmd/gh-actions-lock/verify.go",
    "internal/lockfile/state.go",
    "internal/resolve/pick.go",
    "internal/pin/plan.go",
    "internal/pipeline/parse.go",
    "internal/workflowfile/workflowfile.go",
    "internal/uses/uses.go",
    "internal/config/cooldown.go",
    "internal/tag/tagging.go",
  ];
  const { ignored, watched } = classifyFiles(changed, ghalIgnore);
  deepEqual(ignored, []);
  deepEqual(watched, changed);
});

test("actions-lockfile format and parser files remain watched", () => {
  const changed = [
    "go/pkg/lockfile/lockfile.go",
    "go/pkg/lockfile/pin.go",
    "go/pkg/lockfile/uses.go",
    "schema/lockfile-v0.0.3.json",
    "testdata/composite_action.yml",
  ];
  const { ignored, watched } = classifyFiles(changed, alIgnore);
  deepEqual(ignored, []);
  deepEqual(watched, changed);
});
