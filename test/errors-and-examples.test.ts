import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { closeSync, cpSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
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
  // Inside the repo (not os.tmpdir): the emitted code's `yaml` dependency
  // resolves by walking up to the repo's node_modules, exactly as it would
  // in place. Scratch removal is handled inline (finally) — crash-proofing
  // falls to the .test-scratch-* .gitignore guard.
  return mkdtempSync(path.join(REPO, ".test-scratch-"));
}

test("examples run clean end-to-end (docs are real code)", async () => {
  const root = exampleRoot();
  try {
    if (root !== REPO) {
      const tsc = spawnSync(
        process.execPath,
        ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json", "--outDir", path.join(root, "dist")],
        { cwd: REPO },
      );
      assert.equal(tsc.status, 0, `scratch tsc failed:\n${tsc.stdout}${tsc.stderr}`);
      cpSync(path.join(REPO, "examples"), path.join(root, "examples"), { recursive: true });
    }
    // Capture child stdout through a real file (stdio fd redirect), not a
    // pipe: whatever a hostile/quirky environment (shim wrappers, injected
    // banners, TTY-ish transforms) does between a child's stdout and a
    // parent's pipe read cannot touch a regular-file descriptor. On any
    // failure the captured bytes are dumped as JSON so hidden characters
    // are visible in the assertion message itself.
    for (const [file, expect] of [
      ["examples/parse-and-verify.mjs", ["coverage ok: true"]],
      ["examples/generate-lockfile.mjs", ["deterministic: true"]],
    ] as const) {
      const capPath = path.join(root, `.probe-${file.split("/").pop()}.out`);
      const cap = openSync(capPath, "w");
      try {
        const run = spawnSync(process.execPath, [path.join(root, file)], {
          stdio: ["ignore", cap, "pipe"],
          encoding: "utf8",
        });
        assert.equal(run.status, 0, `${file} exited nonzero:\n${run.stderr}`);
        // Strip ANSI color sequences before matching: environments that
        // force colors into non-TTY children (npm lifecycle scripts inherit
        // color state when the parent terminal is color-capable — e.g.
        // FORCE_COLOR) colorize value-args in console.log; the examples now
        // print single strings to be byte-deterministic, and this guard
        // keeps marker matching robust even if that regresses.
        const captured = readFileSync(capPath, "utf8").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
        for (const marker of expect) {
          assert.ok(
            captured.includes(marker),
            `${file} output missing "${marker}". Captured stdout as JSON:\n${JSON.stringify(captured)}`,
          );
        }
      } finally {
        closeSync(cap);
        rmSync(capPath, { force: true });
      }
    }
  } finally {
    if (root !== REPO) rmSync(root, { recursive: true, force: true });
  }
});
