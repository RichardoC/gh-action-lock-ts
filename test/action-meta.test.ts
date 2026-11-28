/**
 * Ports of github/actions-lockfile go/pkg/lockfile/action_meta_test.go
 * (MIT): Composite/node fixtures from the upstream testdata, YAML anchor
 * rejection, oversize rejection, exact-max acceptance — plus the docker
 * classification and the value-out (invalid reason) split this library
 * uses for YAML-level failures.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { LockfileParseError, MAX_ACTION_META_SIZE, parseActionMeta } from "../src/index.ts";

const TESTDATA = "research/go/actions-lockfile/go/pkg/lockfile/testdata";

/** The upstream composite fixture: two nested uses and one run-only step. */
test("parseActionMeta: composite fixture (action_meta_test.go TestParseActionMeta)", () => {
  const content = readFileSync(`${TESTDATA}/composite_action.yml`, "utf8");
  const meta = parseActionMeta(content);
  assert.deepEqual(meta, { composite: true, uses: ["actions/checkout@v4", "actions/cache@v4"] });
});

/** The upstream node fixture: a non-composite action with no nested uses. */
test("parseActionMeta: node fixture parses as non-composite", () => {
  const content = readFileSync(`${TESTDATA}/node_action.yml`, "utf8");
  const meta = parseActionMeta(content);
  assert.deepEqual(meta, { composite: false, uses: [] });
});

test("parseActionMeta: docker actions are non-composite", () => {
  const meta = parseActionMeta("name: dockerly\nruns:\n  using: docker\n  image: docker://alpine:3.20\n");
  assert.deepEqual(meta, { composite: false, uses: [] });
});

/** TestParseActionMeta_YAMLAnchorsRejected: definition and alias forms. */
test("parseActionMeta: YAML anchors and aliases are rejected with the Go message", () => {
  const withAnchor = `
name: anchored
runs:
  using: composite
  steps:
    - &step
      uses: actions/checkout@v4
    - *step
`;
  const meta = parseActionMeta(withAnchor);
  assert.ok("invalid" in meta);
  // Upstream (TestParseActionMeta_YAMLAnchorsRejected) asserts only this
  // containment — the reported line differs between yaml.v3 and the yaml
  // package's node ranges (content start), so no line number is pinned.
  assert.match(meta.reason, /anchors and aliases are not supported/);
  assert.match(meta.reason, /\(line \d+\)/);

  const aliasOnly = `
defaults:
  run: &run
    shell: bash
runs:
  using: composite
  steps:
    - run: echo \${{ *run }}
`;
  const meta2 = parseActionMeta(aliasOnly);
  assert.ok("invalid" in meta2);
  assert.match(meta2.reason, /anchors and aliases are not supported/);
});

/** TestParseActionMeta_OversizedInputRejected: a typed error, not a value. */
test("parseActionMeta: input over MaxActionMetaSize throws a typed error", () => {
  const base = "name: padded\nruns:\n  using: composite\n  steps:\n    - uses: actions/checkout@v4\n";
  const oversized = base + "#".repeat(MAX_ACTION_META_SIZE - base.length + 1);
  assert.throws(() => parseActionMeta(oversized), (e: unknown) => {
    assert.ok(e instanceof LockfileParseError);
    assert.equal(e.code, "LOCKFILE_ACTION_META_TOO_LARGE");
    assert.match(e.message, /too large/);
    assert.match(e.message, /max \d+/);
    return true;
  });
  // Byte length, not char length: 3-byte "€" chars cross the cap while the
  // char count stays under MAX (a 1:1 chars guard would let this through —
  // the prefilter in parseActionMeta re-encodes inputs over MAX/4 chars).
  assert.throws(() => parseActionMeta("€".repeat(MAX_ACTION_META_SIZE / 3 + 1)), (e: unknown) => {
    assert.ok(e instanceof LockfileParseError);
    assert.equal((e as LockfileParseError).code, "LOCKFILE_ACTION_META_TOO_LARGE");
    return true;
  });
});

/** TestParseActionMeta_ExactMaxSizeAccepted: padded to exactly 1 MiB parses. */
test("parseActionMeta: input at exactly MaxActionMetaSize is accepted", () => {
  const base = "name: padded\nruns:\n  using: composite\n  steps:\n    - uses: actions/checkout@v4\n";
  const meta = parseActionMeta(base + "#".repeat(MAX_ACTION_META_SIZE - base.length));
  assert.deepEqual(meta, { composite: true, uses: ["actions/checkout@v4"] });
});

test("parseActionMeta: malformed YAML is an invalid value carrying the Go error text", () => {
  const meta = parseActionMeta("name: [unclosed\n");
  assert.ok("invalid" in meta);
  assert.match(meta.reason, /parsing action metadata: /);
});

test("parseActionMeta: multiple YAML documents are rejected (yaml.Unmarshal single-document rule)", () => {
  const meta = parseActionMeta("name: one\n---\nname: two\n");
  assert.ok("invalid" in meta);
  assert.match(meta.reason, /single document/);
});

test("parseActionMeta: type mismatches mirror yaml.v3 decode errors", () => {
  const runsScalar = parseActionMeta("name: x\nruns: just-a-string\n");
  assert.ok("invalid" in runsScalar);
  assert.match(runsScalar.reason, /cannot unmarshal/);

  const stepsScalar = parseActionMeta("name: x\nruns:\n  using: composite\n  steps: not-a-list\n");
  assert.ok("invalid" in stepsScalar);
  assert.match(stepsScalar.reason, /cannot unmarshal/);

  const stepScalar = parseActionMeta("name: x\nruns:\n  using: composite\n  steps:\n    - plain-string-step\n");
  assert.ok("invalid" in stepScalar);
  assert.match(stepScalar.reason, /cannot unmarshal/);
});

test("parseActionMeta: missing runs, null runs, and unknown using are non-composite, never errors", () => {
  assert.deepEqual(parseActionMeta("description: nothing to run\n"), { composite: false, uses: [] });
  assert.deepEqual(parseActionMeta("name: x\nruns:\n"), { composite: false, uses: [] });
  assert.deepEqual(parseActionMeta("name: x\nruns:\n  using: webassembly\n"), { composite: false, uses: [] });
  assert.deepEqual(parseActionMeta("name: x\nruns:\n  using:\n"), { composite: false, uses: [] });
});

test("parseActionMeta: composite step uses are kept raw, unclassified, in source order", () => {
  const yml = [
    "name: mixed",
    "runs:",
    "  using: composite",
    "  steps:",
    "    - uses: ${{ matrix.action }}@${{ matrix.ref }}",
    "    - uses:   docker://alpine:3.20  ",
    "    - uses: ./local-helper",
    "    - uses: actions/checkout@v4.3.1",
    "    - run: echo hi",
    "    - uses: ''",
  ].join("\n");
  const meta = parseActionMeta(yml);
  assert.deepEqual(meta, {
    composite: true,
    // Go keeps the strings exactly as written (expressions, docker, local
    // paths included — classified by the resolver, never here); empty uses
    // are skipped per action_meta.go `if step.Uses == "" { continue }`.
    uses: [
      "${{ matrix.action }}@${{ matrix.ref }}",
      "docker://alpine:3.20",
      "./local-helper",
      "actions/checkout@v4.3.1",
    ],
  });
});
