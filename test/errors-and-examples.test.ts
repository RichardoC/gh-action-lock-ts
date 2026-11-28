import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import {
  isLockfileError,
  isLockfileSerializeError,
  parse,
  serialize,
} from "../src/index.ts";

const exec = promisify(execFile);

const REPO = new URL("..", import.meta.url).pathname;

test("writer-side failures throw LockfileSerializeError (distinct class, shared shape)", () => {
  assert.throws(
    () =>
      serialize({
        dependencies: new Map([
          ["a/b@v1", { ref: "v1", commit: "sha1-nothex", owner_id: 1, repo_id: 2 }],
        ]),
        workflows: new Map(),
      }),
    (e) => {
      assert.ok(isLockfileSerializeError(e), "serialize subclass");
      assert.ok(isLockfileError(e), "still a domain error");
      assert.equal(e.constructor.name, "LockfileSerializeError");
      return true;
    },
  );
});

test("reader-side failures stay plain LockfileParseError", () => {
  assert.throws(
    () => parse("version: potato\n"),
    (e) => {
      assert.ok(!isLockfileSerializeError(e), "not the serialize subclass");
      assert.ok(isLockfileError(e));
      assert.equal(e.constructor.name, "LockfileParseError");
      return true;
    },
  );
});

/**
 * Execute the examples exactly as documented (their `../dist/index.js`
 * imports must resolve), against an on-demand build so `npm run check`
 * works from a fresh checkout with no prior `npm run build`. When dist/
 * exists in-repo (the usual dev state after check:pack), the examples run
 * in place.
 */
function exampleRoot(): string {
  if (existsSync(path.join(REPO, "dist", "index.js"))) return REPO;
  const tmp = mkdtempSync(path.join(tmpdir(), "gh-action-lock-examples-"));
  const tsc = spawnSync(
    process.execPath,
    [
      "node_modules/typescript/bin/tsc",
      "-p",
      "tsconfig.json",
      "--outDir",
      path.join(tmp, "dist"),
    ],
    { cwd: REPO },
  );
  assert.equal(tsc.status, 0, `scratch tsc failed:\n${tsc.stdout}${tsc.stderr}`);
  cpSync(path.join(REPO, "examples"), path.join(tmp, "examples"), { recursive: true });
  return tmp;
}

test("examples run clean end-to-end (docs are real code)", async () => {
  const root = exampleRoot();
  for (const [file, expect] of [
    ["examples/parse-and-verify.mjs", ["coverage ok: true"]],
    ["examples/generate-lockfile.mjs", ["deterministic: true"]],
  ] as const) {
    const { stdout } = await exec(process.execPath, [path.join(root, file)], {});
    for (const marker of expect) {
      assert.ok(stdout.includes(marker), `${file} output missing "${marker}":\n${stdout}`);
    }
  }
});
