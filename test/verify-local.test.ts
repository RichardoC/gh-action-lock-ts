import assert from "node:assert/strict";
import { test } from "node:test";

import { verifyLocalCoverage, type Action, type Lockfile, type VerifyLocalFinding } from "../src/index.ts";

/** A 40-hex commit SHA, spelled lowercase. */
const SHA1 = "34e114876b0b11c390a56381ad16ebd13914f8d5";
/** First 12 characters of SHA1, the form findings spell SHAs in. */
const SHORT = "34e114876b0b";

/** Build an in-memory lockfile for the coverage check. */
function lf(deps: Record<string, Action>, workflows: Record<string, string[]>): Lockfile {
  return { version: "v0.0.3", dependencies: new Map(Object.entries(deps)), workflows: new Map(Object.entries(workflows)) };
}

/** The findings of one kind, in order. */
function ofKind(findings: readonly VerifyLocalFinding[], kind: VerifyLocalFinding["kind"]): VerifyLocalFinding[] {
  return findings.filter((f) => f.kind === kind);
}

test("covered remote use produces no findings", () => {
  const lock = lf(
    { "actions/checkout@v4": { ref: "v4", commit: `sha1-${SHA1}`, owner_id: 1, repo_id: 2 } },
    { ".github/workflows/ci.yml": ["actions/checkout@v4"] },
  );
  const r = verifyLocalCoverage(lock, [{ path: ".github/workflows/ci.yml", uses: ["actions/checkout@v4"] }]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.findings, []);
});

test("sub-action path uses match the repo-granularity pin", () => {
  const lock = lf(
    { "actions/cache@v4": { ref: "v4", commit: `sha1-${SHA1}`, owner_id: 1, repo_id: 2 } },
    { ".github/workflows/ci.yml": ["actions/cache@v4"] },
  );
  const r = verifyLocalCoverage(lock, [{ path: ".github/workflows/ci.yml", uses: ["actions/cache/save@v4"] }]);
  assert.deepEqual(r.findings, []);
});

test("uncovered use is an error not-pinned", () => {
  const lock = lf(
    { "actions/checkout@v4": { ref: "v4", commit: `sha1-${SHA1}`, owner_id: 1, repo_id: 2 } },
    { ".github/workflows/ci.yml": ["actions/checkout@v4"] },
  );
  const r = verifyLocalCoverage(lock, [
    { path: ".github/workflows/ci.yml", uses: ["actions/checkout@v4", "actions/setup-node@v4"] },
  ]);
  assert.equal(r.ok, false);
  assert.deepEqual(
    r.findings.map((f) => f.kind),
    ["not-pinned"],
  );
  const f = r.findings[0]!;
  assert.equal(f.severity, "error");
  assert.equal(f.uses, "actions/setup-node@v4");
  assert.equal(f.pinKey, "actions/setup-node@v4");
  assert.equal(f.workflowPath, ".github/workflows/ci.yml");
  assert.equal(f.message, "used in workflow but not pinned in lockfile (actions/setup-node@v4)");
  assert.equal(f.remediation, "pin with `gh actions-lock`");
});

test("untracked workflow (no uses, no lockfile entry) is an error; local/docker/expression never add coverage findings", () => {
  const lock = lf({}, {});
  const r = verifyLocalCoverage(lock, [{ path: ".github/workflows/ci.yml", uses: [] }]);
  assert.deepEqual(
    r.findings.map((f) => [f.kind, f.message]),
    [["not-pinned", "workflow has no lockfile entry"]],
  );
  const [f] = r.findings;
  assert.equal(f!.severity, "error");
  assert.equal(f!.remediation, "run `gh actions-lock` to add it");

  // Tracked workflow: docker images and expressions are simply ignored;
  // the local `./…` action warns but never blocks.
  const tracked = lf({}, { ".github/workflows/ci.yml": [] });
  const r2 = verifyLocalCoverage(tracked, [
    {
      path: ".github/workflows/ci.yml",
      uses: ["./.github/actions/my-composite", "docker://alpine:3.20", "${{ inputs.action }}@v1"],
    },
  ]);
  assert.equal(r2.ok, true);
  assert.deepEqual(
    r2.findings.map((x) => [x.kind, x.severity]),
    [["local-action", "warning"]],
  );
  assert.equal(r2.findings[0]!.message, "cannot follow workspace-local action ./.github/actions/my-composite");
});

test("a tag-keyed pin does not cover a uses: naming its commit", () => {
  const lock = lf(
    { "actions/checkout@v4": { ref: "v4", commit: `sha1-${SHA1}`, owner_id: 1, repo_id: 2 } },
    { ".github/workflows/ci.yml": ["actions/checkout@v4"] },
  );
  const r = verifyLocalCoverage(lock, [{ path: ".github/workflows/ci.yml", uses: [`actions/checkout@${SHA1}`] }]);
  assert.deepEqual(
    r.findings.map((f) => f.kind),
    ["not-pinned", "sha-as-ref", "stale"],
  );
  assert.equal(ofKind(r.findings, "not-pinned")[0]!.uses, `actions/checkout@${SHA1}`);
  assert.equal(ofKind(r.findings, "sha-as-ref")[0]!.severity, "warning");
  assert.equal(
    ofKind(r.findings, "sha-as-ref")[0]!.remediation,
    "pin to a tag instead: https://github.com/actions/checkout/releases",
  );
});

test("a sha-keyed pin does not cover a uses: naming the symbolic ref: ref-changed + stale", () => {
  const lock = lf(
    { [`actions/checkout@${SHA1}`]: { ref: "v4", commit: `sha1-${SHA1}`, owner_id: 1, repo_id: 2 } },
    { ".github/workflows/ci.yml": [`actions/checkout@${SHA1}`] },
  );
  const r = verifyLocalCoverage(lock, [{ path: ".github/workflows/ci.yml", uses: ["actions/checkout@v4"] }]);
  // The mismatched tag is not also reported as not-pinned (RefChanged wins).
  assert.deepEqual(ofKind(r.findings, "not-pinned"), []);
  const changed = ofKind(r.findings, "ref-changed")[0]!;
  assert.equal(changed.severity, "error");
  assert.equal(changed.message, `workflow uses ref "v4" but lockfile pins "${SHA1}"`);
  assert.equal(changed.remediation, "re-run `gh actions-lock` to refresh the lockfile, or revert the uses: line");
  assert.equal(ofKind(r.findings, "stale").length, 1);
});

test("full-SHA uses fold to one spelling: uppercase workflow ref matches the lowercase key", () => {
  const lock = lf(
    { [`actions/checkout@${SHA1}`]: { ref: "v4", commit: `sha1-${SHA1}`, owner_id: 1, repo_id: 2 } },
    { ".github/workflows/ci.yml": [`actions/checkout@${SHA1}`] },
  );
  const r = verifyLocalCoverage(lock, [
    { path: ".github/workflows/ci.yml", uses: [`actions/checkout@${SHA1.toUpperCase()}`] },
  ]);
  assert.deepEqual(
    r.findings.map((f) => f.kind),
    ["sha-as-ref"],
  );
  assert.equal(r.ok, true); // warnings never block
});

test("workflow ref disagrees with the recorded ref: ref-changed error", () => {
  const lock = lf(
    { "actions/checkout@v4": { ref: "v4", commit: `sha1-${SHA1}`, owner_id: 1, repo_id: 2 } },
    { ".github/workflows/ci.yml": ["actions/checkout@v4"] },
  );
  const r = verifyLocalCoverage(lock, [
    { path: ".github/workflows/ci.yml", uses: ["actions/checkout@v3", "actions/setup-node@v3"] },
  ]);
  const changed = ofKind(r.findings, "ref-changed")[0]!;
  assert.equal(changed.severity, "error");
  assert.equal(changed.message, 'workflow uses ref "v3" but lockfile pins "v4"');
  // setup-node has no entry at all: reported as not-pinned, not ref-changed.
  assert.equal(ofKind(r.findings, "not-pinned")[0]!.pinKey, "actions/setup-node@v3");
});

test("stale fires when the lockfile records a pin the workflow dropped", () => {
  const lock = lf(
    {
      "actions/checkout@v4": { ref: "v4", commit: `sha1-${SHA1}`, owner_id: 1, repo_id: 2 },
      "actions/cache@v4": { ref: "v4", commit: `sha1-${SHA1}`, owner_id: 1, repo_id: 3 },
    },
    { ".github/workflows/ci.yml": ["actions/checkout@v4", "actions/cache@v4"] },
  );
  const r = verifyLocalCoverage(lock, [{ path: ".github/workflows/ci.yml", uses: ["actions/checkout@v4"] }]);
  const stale = ofKind(r.findings, "stale")[0]!;
  assert.equal(stale.severity, "error");
  assert.equal(stale.pinKey, "actions/cache@v4");
  assert.equal(stale.workflowPath, ".github/workflows/ci.yml");
  assert.equal(stale.message, "lockfile pins actions/cache@v4 but no uses: in this workflow references it");
  assert.equal(stale.remediation, "run `gh actions-lock` to prune the unused entry");
  assert.equal(r.ok, false);
});

test("own-SHA entry the workflow names: one entry finding, no repo-level duplicate", () => {
  const key = `owner/repo@${SHA1}`;
  const lock = lf(
    { [key]: { ref: SHA1, commit: `sha1-${SHA1}`, owner_id: 1, repo_id: 2 } },
    { ".github/workflows/ci.yml": [key] },
  );
  const r = verifyLocalCoverage(lock, [{ path: ".github/workflows/ci.yml", uses: [key] }]);
  assert.deepEqual(
    r.findings.map((f) => [f.kind, f.severity]),
    [
      ["not-pinned", "error"],
      ["sha-as-ref", "warning"],
    ],
  );
  const f = ofKind(r.findings, "not-pinned")[0]!;
  assert.equal(f.pinKey, key);
  assert.equal(f.uses, key);
  assert.equal(
    f.message,
    `lock entry for ${key} records ref ${SHORT}, a commit SHA rather than the tag or branch it was taken from; the Actions backend rejects this pin`,
  );
  assert.equal(f.remediation, "run `gh actions-lock` to record the tag or branch this commit came from");
});

test("repo-level own-SHA findings: orphan, held-by-parent, and workflow-listed variants", () => {
  const key = `owner/repo@${SHA1}`;
  // Orphan: nothing reaches it — drop it.
  const orphan = lf({ [key]: { ref: SHA1, commit: `sha1-${SHA1}` } }, {});
  const r1 = verifyLocalCoverage(orphan, []);
  assert.equal(r1.ok, false);
  assert.deepEqual(
    r1.findings.map((f) => [f.kind, f.workflowPath, f.remediation]),
    [["not-pinned", undefined, "run `gh actions-lock` to drop it"]],
  );
  assert.equal(
    r1.findings[0]!.message,
    `lock entry for ${key}, used by no workflow, records ref ${SHORT}, a commit SHA rather than the tag or branch it was taken from; the Actions backend rejects this pin`,
  );

  // Held only through another entry's `uses:`; no scanned workflow lists it.
  const held = lf(
    {
      [key]: { ref: SHA1, commit: `sha1-${SHA1}` },
      "owner/parent@v1": { ref: "v1", commit: `sha1-${SHA1}`, owner_id: 1, repo_id: 2, uses: [key] },
    },
    { ".github/workflows/ci.yml": ["owner/parent@v1"] },
  );
  const r2 = verifyLocalCoverage(held, [{ path: ".github/workflows/ci.yml", uses: ["owner/parent@v1"] }]);
  const held2 = r2.findings.filter((f) => f.pinKey === key);
  assert.equal(held2.length, 1);
  assert.match(held2[0]!.message, /, used by owner\/parent@v1, records ref /);
  assert.equal(
    held2[0]!.remediation,
    "run `gh actions-lock` without workflow paths to record the tag or branch this commit came from; if none contains it, upgrade or replace owner/parent@v1",
  );

  // Listed by an unscanned recorded workflow: the finding names that file.
  const listed = lf({ [key]: { ref: SHA1, commit: `sha1-${SHA1}` } }, { ".github/workflows/other.yml": [key] });
  const r3 = verifyLocalCoverage(listed, []);
  assert.equal(r3.findings.length, 1);
  assert.equal(r3.findings[0]!.workflowPath, ".github/workflows/other.yml");
  assert.equal(
    r3.findings[0]!.message,
    `lock entry for ${key}, in .github/workflows/other.yml, records ref ${SHORT}, a commit SHA rather than the tag or branch it was taken from; the Actions backend rejects this pin`,
  );
});

test("an own-SHA entry a stale finding already blocked on is not re-reported", () => {
  const key = `owner/repo@${SHA1}`;
  const lock = lf({ [key]: { ref: SHA1, commit: `sha1-${SHA1}` } }, { ".github/workflows/ci.yml": [key] });
  // The scanned workflow lists the entry but names nothing: the stale
  // error carries the entry identity, so no repo-level duplicate fires.
  const r = verifyLocalCoverage(lock, [{ path: ".github/workflows/ci.yml", uses: [] }]);
  assert.deepEqual(
    r.findings.map((f) => [f.kind, f.pinKey]),
    [["stale", key]],
  );
});

test("self-repository $/ uses need no coverage; $/…@ref is an error", () => {
  const lock = lf({}, { ".github/workflows/ci.yml": [] });
  const okRun = verifyLocalCoverage(lock, [
    { path: ".github/workflows/ci.yml", uses: ["$/actions/foo", "actions/checkout@v4"] },
  ]);
  // checkout is genuinely uncovered; the `$/…` use adds no finding.
  assert.deepEqual(
    okRun.findings.map((f) => f.kind),
    ["not-pinned"],
  );

  const badRun = verifyLocalCoverage(lock, [
    { path: ".github/workflows/ci.yml", uses: ["$/actions/foo@v1"] },
  ]);
  const f = ofKind(badRun.findings, "invalid-self-repository-ref")[0]!;
  assert.equal(f.severity, "error");
  assert.equal(f.message, "self repository actions must not carry an @ref: $/actions/foo@v1");
  assert.equal(f.remediation, "drop the `@ref` suffix — `$/…` always resolves to the running ref");
});

test("remote reusable workflow files need pins; local ones warn", () => {
  const lock = lf(
    { "owner/repo@v1": { ref: "v1", commit: `sha1-${SHA1}`, owner_id: 1, repo_id: 2 } },
    { ".github/workflows/ci.yml": ["owner/repo@v1"] },
  );
  const r = verifyLocalCoverage(lock, [
    {
      path: ".github/workflows/ci.yml",
      uses: ["owner/repo/.github/workflows/ci.yml@v1", "./.github/workflows/local.yml"],
    },
  ]);
  assert.deepEqual(
    r.findings.map((f) => f.kind),
    ["local-action"],
  );
  assert.equal(r.ok, true);
  assert.deepEqual(ofKind(r.findings, "not-pinned"), []);
});

test("a uses value that parses to nothing is reported, never skipped", () => {
  const lock = lf({}, {});
  const r = verifyLocalCoverage(lock, [{ path: "wf.yml", uses: ["plain-action-name"] }]);
  const f = ofKind(r.findings, "invalid-workflow")[0]!;
  assert.equal(f.severity, "error");
  assert.equal(f.uses, "plain-action-name");
  assert.equal(f.workflowPath, "wf.yml");
  assert.equal(f.message, 'could not parse workflow: unparseable uses value "plain-action-name"');
});

test("findings keep per-workflow input order; workflow paths need no ./ prefix", () => {
  const lock = lf({}, {});
  const r = verifyLocalCoverage(lock, [
    { path: ".github/workflows/a.yml", uses: ["./local", "docker://alpine:3.20"] },
    { path: "./.github/workflows/b.yml", uses: ["actions/checkout@v4"] },
  ]);
  assert.deepEqual(
    r.findings.map((f) => [f.workflowPath, f.kind]),
    [
      [".github/workflows/a.yml", "local-action"],
      [".github/workflows/a.yml", "not-pinned"], // untracked
      ["./.github/workflows/b.yml", "not-pinned"], // the caller's own spelling is kept
    ],
  );
});

test("ok is true with warnings only", () => {
  const lock = lf({}, { ".github/workflows/ci.yml": [] });
  const r = verifyLocalCoverage(lock, [{ path: ".github/workflows/ci.yml", uses: ["./local"] }]);
  assert.equal(r.ok, true);
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0]!.severity, "warning");
});

test("a './'-prefixed workflow path matches its repo-relative lockfile entry", () => {
  const lock = lf(
    { "actions/checkout@v4": { ref: "v4", commit: `sha1-${SHA1}`, owner_id: 1, repo_id: 2 } },
    { ".github/workflows/ci.yml": ["actions/checkout@v4"] },
  );
  // Would double-report (untracked + stale) if the key weren't normalized.
  const r = verifyLocalCoverage(lock, [{ path: "./.github/workflows/ci.yml", uses: ["actions/checkout@v4"] }]);
  assert.deepEqual(r.findings, []);
});
