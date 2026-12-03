#!/bin/sh
# probe.sh — byte-level diagnostics for the "examples run clean end-to-end" failure.
# Run from the repo root:  sh probe.sh
# Safe: only spawns node child processes and prints captured bytes.

echo "== node in use:"
which node
node -p "process.version + ' at ' + process.execPath"

echo
echo "== direct child-spawn probe (5 runs):"
node --input-type=module -e '
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execFile);
let bad = 0;
for (let i = 1; i <= 5; i++) {
  const { stdout } = await exec(process.execPath, ["examples/parse-and-verify.mjs"]);
  const ok = stdout.includes("coverage ok: true");
  if (!ok) bad++;
  console.log("run", i, "includes:", ok, ok ? "" : "raw JSON: " + JSON.stringify(stdout));
}
console.log("failures:", bad, "of 5");
'

echo
echo "== the actual failing test file (same invocation the gate uses):"
node --experimental-strip-types --test test/errors-and-examples.test.ts 2>&1 | tail -15

echo
echo "== done. Paste everything above this line back."
