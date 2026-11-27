import assert from "node:assert/strict";
import { test } from "node:test";

import {
  LOCKFILE_PATH,
  LOCKFILE_VERSION,
  SUPPORTED_LOCKFILE_VERSIONS,
} from "../src/index.ts";

test("exports lockfile constants", () => {
  assert.equal(LOCKFILE_VERSION, "v0.0.3");
  assert.equal(LOCKFILE_PATH, ".github/workflows/actions.lock");
  assert.deepEqual([...SUPPORTED_LOCKFILE_VERSIONS], [
    "v0.0.1",
    "v0.0.2",
    "v0.0.3",
  ]);
});
