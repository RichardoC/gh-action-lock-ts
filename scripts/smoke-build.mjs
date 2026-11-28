#!/usr/bin/env node
/**
 * Post-build smoke: both emitted formats load and agree on the public face,
 * and each copy still bootstraps the golden semantics (double-format test
 * libraries run per release; this cheap every-build variant).
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const esm = await import("../dist/index.js");
const require = createRequire(import.meta.url);
const cjs = require("../dist-cjs/index.js");

const face = ["parse", "parseWithPolicy", "serialize", "verifyLocalCoverage", "verifyPins", "resolveLockfile"];
for (const name of face) {
  if (typeof esm[name] !== "function") throw new Error(`ESM dist lost export: ${name}`);
  if (typeof cjs[name] !== "function") throw new Error(`CJS dist lost export: ${name}`);
}
if (esm.LOCKFILE_VERSION !== cjs.LOCKFILE_VERSION) {
  throw new Error(`format drift: LOCKFILE_VERSION ${esm.LOCKFILE_VERSION} vs ${cjs.LOCKFILE_VERSION}`);
}

// Read-your-own-writer in both dists: the committed producer golden must
// round-trip byte-identically through each emit.
const golden = readFileSync(new URL("../test/fixtures/gh-actions-lock-v0.0.3.lock", import.meta.url), "utf8");
for (const [label, lib] of [["esm", esm], ["cjs", cjs]]) {
  if (lib.serialize(lib.parse(golden)) !== golden) throw new Error(`${label} dist golden round-trip failed`);
}
console.log("smoke: esm + cjs dists agree; golden round-trips both");
