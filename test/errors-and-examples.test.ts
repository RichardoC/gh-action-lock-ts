import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";

import {
  isLockfileError,
  isLockfileSerializeError,
  parse,
  serialize,
} from "../src/index.ts";

const exec = promisify(execFile);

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

test("examples run clean end-to-end (docs are real code)", async () => {
  for (const [file, expect] of [
    ["examples/parse-and-verify.mjs", ["coverage ok: true"]],
    ["examples/generate-lockfile.mjs", ["deterministic: true"]],
  ] as const) {
    const { stdout } = await exec(process.execPath, [file], { cwd: new URL("..", import.meta.url).pathname });
    for (const marker of expect) {
      assert.ok(stdout.includes(marker), `${file} output missing "${marker}":\n${stdout}`);
    }
  }
});
