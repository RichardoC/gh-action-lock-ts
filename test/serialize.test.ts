import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { LockfileParseError, LOCKFILE_PATH, parse, serialize } from "../src/index.ts";

/** The producer's own committed lockfile (v0.0.3, github.com home). */
const GOLDEN_V003 = readFileSync(new URL("./fixtures/gh-actions-lock-v0.0.3.lock", import.meta.url), "utf8");

test("serialize round-trips the real v0.0.3 lockfile byte-identically", () => {
  const f = parse(GOLDEN_V003);
  const bytes = serialize(f);
  assert.equal(bytes, GOLDEN_V003);
});

test("serialize is deterministic across repeated calls and insertion order", () => {
  const f = parse(GOLDEN_V003);
  assert.equal(serialize(f), serialize(f));
  // Same content, different Map insertion order → same bytes.
  const reversedDeps = new Map([...f.dependencies].reverse());
  const reversedWfs = new Map([...f.workflows].reverse());
  const shuffled = { ...f, dependencies: reversedDeps, workflows: reversedWfs };
  assert.equal(serialize(shuffled), serialize(f));
});

test("serialize sorts workflow paths, pins, dependencies, and uses", () => {
  const bytes = serialize(
    {
      dependencies: new Map<string, import("../src/index.ts").Action>([
        [
          "b/b@v1",
          {
            ref: "v1",
            commit: "sha1-34e114876b0b11c390a56381ad16ebd13914f8d5",
            owner_id: 2,
            repo_id: 2,
            uses: ["b/c@v2", "b/c@v1"],
          },
        ],
        [
          "a/b@v1",
          { ref: "v1", commit: "sha1-34e114876b0b11c390a56381ad16ebd13914f8d5", owner_id: 1, repo_id: 2 },
        ],
      ]),
      workflows: new Map([
        [".github/workflows/z.yml", ["b/b@v1", "a/b@v1"]],
        [".github/workflows/a.yml", ["a/b@v1"]],
        [".github/workflows/empty.yml", []],
      ]),
    },
    { header: false },
  );
  const expected = `version: 'v0.0.3'
workflows:
    '.github/workflows/a.yml':
        - 'a/b@v1'
    '.github/workflows/empty.yml': []
    '.github/workflows/z.yml':
        - 'a/b@v1'
        - 'b/b@v1'
dependencies:
    'a/b@v1':
        ref: 'v1'
        commit: 'sha1-34e114876b0b11c390a56381ad16ebd13914f8d5'
        owner_id: 1
        repo_id: 2
    'b/b@v1':
        ref: 'v1'
        commit: 'sha1-34e114876b0b11c390a56381ad16ebd13914f8d5'
        owner_id: 2
        repo_id: 2
        uses:
            - 'b/c@v1'
            - 'b/c@v2'
`;
  assert.equal(bytes, expected);
});

test("hostname written only when not the home host; non-compliant host rejected", () => {
  const build = (hostname: string | undefined) =>
    serialize(
      {
        dependencies: new Map([
          ["a/b@v1", { hostname, ref: "v1", commit: "sha1-34e114876b0b11c390a56381ad16ebd13914f8d5", owner_id: 1, repo_id: 2 }],
        ]),
        workflows: new Map(),
      },
      { header: false },
    );
  // home host github.com: omitted
  assert.ok(!build("github.com").includes("hostname"));
  assert.ok(!build(undefined).includes("hostname"));
  // The only writable non-home hostname is github.com (Go parity);
  // anything else is a hard error even on GHE tenants.
  assert.throws(
    () => build("octocorp.ghe.com"),
    (e: unknown) => (e as LockfileParseError).code === "LOCKFILE_INVALID_FIELD_VALUE" && /not the home host/.test(e instanceof Error ? e.message : ""),
  );

  // homeHost override: github.com-bound pin on a GHE.com tenant gets hostname
  const withGheHome = serialize(
    {
      dependencies: new Map([
        ["a/b@v1", { hostname: "github.com", ref: "v1", commit: "sha1-34e114876b0b11c390a56381ad16ebd13914f8d5", owner_id: 1, repo_id: 2 }],
      ]),
      workflows: new Map(),
    },
    { homeHost: "tenant.ghe.com", header: false },
  );
  assert.ok(withGheHome.includes("hostname: 'github.com'"));

  // A host that is neither home nor github.com is a hard error.
  assert.throws(
    () => build("evil.example.com"),
    (e: unknown) => (e as LockfileParseError).code === "LOCKFILE_INVALID_FIELD_VALUE" && /not the home host/.test(e instanceof Error ? e.message : ""),
  );
});

test("refs that look like floats or booleans are quoted", () => {
  const bytes = serialize(
    {
      dependencies: new Map([
        ["a/b@1.0", { ref: "1.0", commit: "sha1-34e114876b0b11c390a56381ad16ebd13914f8d5", owner_id: 1, repo_id: 2 }],
        ["c/d@no", { ref: "no", commit: "sha1-34e114876b0b11c390a56381ad16ebd13914f8d5", owner_id: 1, repo_id: 3 }],
      ]),
      workflows: new Map(),
    },
    { header: false },
  );
  assert.ok(bytes.includes("'a/b@1.0':"));
  assert.ok(bytes.includes("ref: '1.0'"));
  assert.ok(bytes.includes("'c/d@no':"));
  assert.ok(bytes.includes("ref: 'no'"));
  // single quotes inside values double over
  const quoted = serialize(
    {
      dependencies: new Map([["a/b@it's", { ref: "it's", commit: "sha1-34e114876b0b11c390a56381ad16ebd13914f8d5", owner_id: 1, repo_id: 2 }]]),
      workflows: new Map(),
    },
    { header: false },
  );
  assert.ok(quoted.includes("'a/b@it''s':"));
});

test("serialize output stays under the 1 MiB parse cap and re-parses cleanly", () => {
  const f = parse(GOLDEN_V003);
  const bytes = serialize(f);
  const reparsed = parse(bytes);
  assert.equal(reparsed.dependencies.size, f.dependencies.size);
  assert.deepEqual([...reparsed.workflows.keys()].sort(), [...f.workflows.keys()].sort());
});

test("LOCKFILE_PATH constant", () => {
  assert.equal(LOCKFILE_PATH, ".github/workflows/actions.lock");
});
