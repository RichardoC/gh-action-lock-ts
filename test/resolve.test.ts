/**
 * Offline tests for resolveLockfile (the M2 lockfile generator) against a
 * fully mocked LockfileResolver. Ports the behaviors locked in with the
 * supervisor: remote-composite descendants stay in DAG edges, local-composite
 * dependencies expand into each caller's workflow list, and remote reusable
 * workflow uses pin at OWNER/REPO@REF (divergence
 * from gh-actions-lock #179 required by the verifyLocalCoverage contract),
 * The depth cap: the default policy THROWS the typed MaxDepthExceededError
 * (explicit failure), and the "finding" policy downgrades to the Go-style
 * dual warning (finding + process.emitWarning). Both are covered.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEFAULT_MAX_RECURSION_DEPTH,
  GitHubClientError,
  isMaxDepthExceededError,
  MAX_DEPTH_EXCEEDED_WARNING_CODE,
  MAX_DEPTH_EXCEEDED_WARNING_TYPE,
  parse,
  resolveLockfile,
  verifyLocalCoverage,
  verifyLocalCoverageWithLocalActions,
  type GitHubClient,
  type LockfileResolver,
  type RepoIdentity,
  type ResolvedRef,
  type WorkflowUses,
} from "../src/index.ts";

const A_SHA = "34e114876b0b11c390a56381ad16ebd13914f8d5";
const B_SHA = "de0fac2e4500dabe0009e67214ff5f5447ce83dd";
const C_SHA = "00112233445566778899aabbccddeeff00112233";

/**
 * Scriptable LockfileResolver: refs map "owner/repo@ref" → commit (or
 * undefined = not found, or an Error to throw); repos maps nwo → identity;
 * manifests maps "owner/repo@commit" (or "owner/repo/path@commit") →
 * action.yml text (absent = 404 leaf); tags/branches map
 * "owner/repo@sha" → name. Counts fetches, supports a per-call latency.
 */
class MockResolver implements GitHubClient, LockfileResolver {
  fetchCalls = 0;
  refCalls = 0;
  maxInFlight = 0;
  private inFlight = 0;
  private readonly refs: Record<string, string | undefined | Error>;
  private readonly repos: Record<string, RepoIdentity | undefined>;
  private readonly manifests: Record<string, string | undefined>;
  private readonly tags: Record<string, string | undefined>;
  private readonly branches: Record<string, string | undefined>;
  private readonly delay: (call: number) => Promise<void>;

  constructor(spec: {
    refs?: Record<string, string | undefined | Error>;
    repos?: Record<string, RepoIdentity | undefined>;
    manifests?: Record<string, string | undefined>;
    tags?: Record<string, string | undefined>;
    branches?: Record<string, string | undefined>;
    delay?: (call: number) => Promise<void>;
  }) {
    this.refs = spec.refs ?? {};
    this.repos = spec.repos ?? {};
    this.manifests = spec.manifests ?? {};
    this.tags = spec.tags ?? {};
    this.branches = spec.branches ?? {};
    this.delay = spec.delay ?? (() => Promise.resolve());
  }

  async resolveRef(owner: string, repo: string, ref: string): Promise<ResolvedRef | undefined> {
    this.refCalls++;
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    await this.delay(0);
    this.inFlight--;
    const hit = this.refs[`${owner}/${repo}@${ref}`];
    if (hit instanceof Error) throw hit;
    return hit === undefined ? undefined : { commit: hit, kind: /^[0-9a-fA-F]{40,64}$/.test(ref) ? "sha" : "tag" };
  }

  async repoIdentity(owner: string, repo: string): Promise<RepoIdentity | undefined> {
    await this.delay(0);
    return this.repos[`${owner}/${repo}`] ?? this.repos[`${owner}/${repo.toLowerCase()}`];
  }

  async fetchActionYml(owner: string, repo: string, ref: string): Promise<string | undefined> {
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    this.fetchCalls++;
    const r = await this.delay(this.fetchCalls);
    this.inFlight--;
    return this.manifests[`${owner}/${repo}@${ref}`];
  }

  async fetchActionYmlAt(owner: string, repo: string, path: string, ref: string): Promise<string | undefined> {
    await this.delay(0);
    return this.manifests[`${owner}/${repo}/${path}@${ref}`];
  }

  async findTagForCommit(owner: string, repo: string, sha: string): Promise<string | undefined> {
    await this.delay(0);
    return this.tags[`${owner}/${repo}@${sha}`];
  }

  async findBranchForCommit(owner: string, repo: string, sha: string): Promise<string | undefined> {
    await this.delay(0);
    return this.branches[`${owner}/${repo}@${sha}`];
  }
}

/** One workflow input. */
const wf = (path: string, uses: readonly string[]): WorkflowUses => ({ path, uses });

/** A composite action.yml manifest naming the given uses. */
const composite = (...uses: readonly string[]): string =>
  `name: c\nruns:\n  using: composite\n  steps:\n${uses.map((u) => `    - uses: ${u}\n`).join("")}`;

/** Capture process.emitWarning calls for the duration of an async body. */
async function captureWarnings(body: () => Promise<void>): Promise<{ message: unknown; options: unknown }[]> {
  const captured: { message: unknown; options: unknown }[] = [];
  const original = process.emitWarning;
  (process as { emitWarning: unknown }).emitWarning = (warning: unknown, options?: unknown) => {
    captured.push({ message: warning, options });
  };
  try {
    await body();
  } finally {
    (process as { emitWarning: unknown }).emitWarning = original;
  }
  return captured;
}

// ── the graph shape most tests share: workflow → composite → nested → leaf ──

function dagResolver(opts?: { delay?: (call: number) => Promise<void> }): MockResolver {
  return new MockResolver({
    delay: opts?.delay,
    refs: { "octo/comp@v1": A_SHA, "octo/nested@v2": B_SHA, "actions/leaf@v5": C_SHA },
    repos: {
      "octo/comp": { ownerId: 11, repoId: 12 },
      "octo/nested": { ownerId: 11, repoId: 13 },
      "actions/leaf": { ownerId: 21, repoId: 22 },
    },
    manifests: {
      // class="rli-01" fetched at its COMMIT, never the moving ref.
      [`octo/comp@${A_SHA}`]: composite("actions/leaf@v5", "octo/nested@v2", "./local-thing", "docker://alpine:3.20"),
      [`octo/nested@${B_SHA}`]: composite("actions/leaf@v5"),
      // actions/leaf is a node action: no composite, no step uses.
      [`actions/leaf@${C_SHA}`]: "name: leaf\nruns:\n  using: node20\n  main: index.js\n",
    },
  });
}

/** The baseline workflow: one direct pin whose manifest pulls in the DAG. */
const DAG_USES = "octo/comp@v1";

test("transitive DAG: entries get uses edges, workflows stay byte-parseable", async () => {
  const r = await resolveLockfile([wf(".github/workflows/ci.yml", [DAG_USES])], dagResolver());
  assert.equal(r.ok, true);
  assert.deepEqual(r.findings.map((f) => [f.kind, f.severity]), [["composite-local", "warning"]]);

  const comp = r.lockfile.dependencies.get("octo/comp@v1")!;
  assert.equal(comp.commit, `sha1-${A_SHA}`);
  assert.equal(comp.ref, "v1");
  assert.deepEqual(comp.uses, ["actions/leaf@v5", "octo/nested@v2"]);
  assert.deepEqual(r.lockfile.dependencies.get("octo/nested@v2")!.uses, ["actions/leaf@v5"]);
  assert.equal(r.lockfile.dependencies.get("actions/leaf@v5")!.uses, undefined);

  // ./local-thing pinned nothing, docker and expressions skipped (uses.Classify).
  assert.equal([...r.lockfile.dependencies.keys()].length, 3);
});

test("transitive DAG: text re-parses clean through parse() (detectUsesCycle safe)", async () => {
  const r = await resolveLockfile([wf(".github/workflows/ci.yml", [DAG_USES])], dagResolver());
  const parsed = parse(r.text);
  assert.deepEqual([...parsed.workflows.get(".github/workflows/ci.yml")!], ["octo/comp@v1"]);
  assert.equal(parsed.dependencies.get("octo/comp@v1")!.commit, `sha1-${A_SHA}`);
});

test("remote-composite descendants stay in DAG edges, not workflow lists", async () => {
  const r = await resolveLockfile(
    [wf(".github/workflows/ci.yml", ["octo/comp@v1", "actions/leaf@v5"])],
    dagResolver(),
  );
  const list = r.lockfile.workflows.get(".github/workflows/ci.yml")!;
  // Direct pins only: leaf used directly AND nested's transitive leaf NOT listed.
  assert.deepEqual(list, ["actions/leaf@v5", "octo/comp@v1"]);
  assert.ok(!list.includes("octo/nested@v2"), "transitive pins stay out of the workflow list");
  // The nested composite IS a dependency entry carrying its own uses edge.
  assert.ok(r.lockfile.dependencies.has("octo/nested@v2"));
  const parsed = parse(r.text);
  assert.deepEqual(parsed.workflows.get(".github/workflows/ci.yml"), list);
});

test("visited-set no-rework: the same owner/repo@commit manifest is fetched once", async () => {
  // actions/leaf is reached directly, via octo/comp, AND via octo/nested;
  // octo/comp's use of the nested parent reuses its own visit key once.
  const m = dagResolver();
  await resolveLockfile(
    [wf(".github/workflows/ci.yml", ["octo/comp@v1", "actions/leaf@v5"]), wf(".github/workflows/x.yml", ["octo/comp@v1"])],
    m,
  );
  assert.equal(m.fetchCalls, 3); // comp, nested, leaf — once each
});

test("manifests are fetched at the COMMIT, never the moving ref", async () => {
  const seenRefs: string[] = [];
  const m = dagResolver();
  const fetch = m.fetchActionYml.bind(m);
  m.fetchActionYml = async (owner, repo, ref) => {
    seenRefs.push(ref);
    return fetch(owner, repo, ref);
  };
  await resolveLockfile([wf("ci.yml", [DAG_USES])], m);
  // Byte-sort order of the three hex SHAs, not the use order.
  assert.deepEqual(seenRefs.sort(), [C_SHA, A_SHA, B_SHA]);
  assert.ok(m.refCalls >= 3, "resolveRef saw the written (moving) refs");
  assert.ok(!seenRefs.includes("v1") && !seenRefs.includes("v2") && !seenRefs.includes("v5"));
});

test("remote reusable workflow uses pin at OWNER/REPO@REF (supervisor decision; #179 divergence)", async () => {
  const m = new MockResolver({
    refs: { "octo/repo@v3": A_SHA },
    repos: { "octo/repo": { ownerId: 41, repoId: 42 } },
    // No manifest at the repo root: a reusable workflow has none — a leaf.
    manifests: {},
  });
  const r = await resolveLockfile(
    [wf(".github/workflows/ci.yml", ["octo/repo/.github/workflows/ci.yml@v3"])],
    m,
  );
  assert.ok(r.lockfile.dependencies.has("octo/repo@v3"), "pinned, path dropped");
  assert.deepEqual(r.lockfile.workflows.get(".github/workflows/ci.yml"), ["octo/repo@v3"]);
  assert.equal(r.findings.length, 0, JSON.stringify(r.findings));
  // The committed verifyLocalCoverage contract passes on the generated text.
  const parsed = parse(r.text);
  const v = verifyLocalCoverage(parsed, [
    wf(".github/workflows/ci.yml", ["octo/repo/.github/workflows/ci.yml@v3"]),
  ]);
  assert.equal(v.ok, true, JSON.stringify(v.findings));
});

test("symbolic refs resolve forward: entry.ref is the ref as written", async () => {
  const r = await resolveLockfile([wf("ci.yml", [DAG_USES])], dagResolver());
  const e = r.lockfile.dependencies.get("octo/comp@v1")!;
  assert.equal(e.ref, "v1");
  assert.equal(e.commit, `sha1-${A_SHA}`);
  assert.equal(e.owner_id, 11);
  assert.equal(e.repo_id, 12);
});

test("full-SHA pin: tag reverse lookup records the tag as the entry ref (ReverseLookup)", async () => {
  const full = new MockResolver({
    refs: { [`octo/comp@${A_SHA}`]: A_SHA, "actions/leaf@v5": C_SHA },
    repos: { "octo/comp": { ownerId: 11, repoId: 12 }, "actions/leaf": { ownerId: 21, repoId: 22 } },
    manifests: { [`octo/comp@${A_SHA}`]: composite("actions/leaf@v5") },
    tags: { [`octo/comp@${A_SHA}`]: "v1.2.3", [`actions/leaf@${C_SHA}`]: "v5.0.1" },
  });
  const r = await resolveLockfile(
    [wf("ci.yml", [`octo/comp@${A_SHA.toUpperCase()}`, "actions/leaf@v5"])],
    full,
  );
  // Uppercase SHA spellings lower into the canonical key (canonicalRef).
  const e = r.lockfile.dependencies.get(`octo/comp@${A_SHA}`)!;
  assert.equal(e.ref, "v1.2.3", "SHA-keyed entry records the discovered tag");
  assert.equal(e.commit, `sha1-${A_SHA}`);
  assert.equal(r.lockfile.dependencies.get("actions/leaf@v5")!.ref, "v5");
  assert.ok(r.ok);
  assert.equal(r.findings.length, 0, JSON.stringify(r.findings));
});

test("full-SHA pin: branch reverse lookup runs when no tag exists (DiscoverContaining order)", async () => {
  const m = new MockResolver({
    refs: { [`actions/leaf@${C_SHA}`]: C_SHA },
    repos: { "actions/leaf": { ownerId: 21, repoId: 22 } },
    manifests: { [`actions/leaf@${C_SHA}`]: "name: l\nruns:\n  using: node20\n" },
    tags: { [`actions/leaf@${C_SHA}`]: undefined },
    branches: { [`actions/leaf@${C_SHA}`]: "main" },
  });
  const r = await resolveLockfile([wf("ci.yml", [`actions/leaf@${C_SHA}`])], m);
  assert.equal(r.lockfile.dependencies.get(`actions/leaf@${C_SHA}`)!.ref, "main");
  assert.equal(r.ok, true);
});

test("full-SHA pin without any symbolic ref: own-SHA entry + no-symbolic-ref warning", async () => {
  const m = new MockResolver({
    refs: { [`actions/leaf@${C_SHA}`]: C_SHA },
    repos: { "actions/leaf": { ownerId: 21, repoId: 22 } },
    manifests: { [`actions/leaf@${C_SHA}`]: "name: l\nruns:\n  using: node20\n" },
    // no tags, no branches: findTagForCommit/findBranchForCommit miss.
  });
  const r = await resolveLockfile([wf("ci.yml", [`actions/leaf@${C_SHA}`])], m);
  const f = r.findings[0]!;
  assert.equal(f.kind, "no-symbolic-ref");
  assert.equal(f.severity, "warning");
  assert.equal(f.pinKey, `actions/leaf@${C_SHA}`);
  assert.match(f.message, /Actions backend rejects this pin/);
  const e = r.lockfile.dependencies.get(`actions/leaf@${C_SHA}`)!;
  assert.equal(e.ref, C_SHA, "ref falls back to the lowered SHA");
  assert.equal(r.ok, true, "warnings alone keep ok true");
});

test("identity-missing: repo invisible → error finding, entry omitted", async () => {
  const m2 = new MockResolver({
    refs: { "octo/comp@v1": A_SHA },
    repos: { "octo/comp": undefined },
    manifests: { [`octo/comp@${A_SHA}`]: composite("actions/leaf@v5") },
  });
  const r = await resolveLockfile([wf("ci.yml", ["octo/comp@v1"])], m2);
  assert.equal(r.ok, false);
  const f = r.findings.find((x) => x.kind === "identity-missing")!;
  assert.equal(f.severity, "error");
  assert.equal(f.pinKey, "octo/comp@v1");
  assert.ok(!r.lockfile.dependencies.has("octo/comp@v1"));
  assert.deepEqual(r.lockfile.workflows.get("ci.yml"), []);
});

test("ref-unresolvable: missing ref → error, entry omitted (RefNotFoundError wording)", async () => {
  const m = new MockResolver({
    refs: { "octo/components@v1": undefined },
    repos: { "octo/components": { ownerId: 1, repoId: 2 } },
    manifests: {},
  });
  const r = await resolveLockfile([wf("ci.yml", ["octo/components@v1"])], m);
  const f = r.findings.find((x) => x.kind === "ref-unresolvable")!;
  assert.equal(f.pinKey, "octo/components@v1");
  assert.match(f.message, /version "v1" does not exist/);
  assert.equal(r.ok, false);
  assert(!r.lockfile.dependencies.has("octo/components@v1"));
});

test("network failure on resolveRef: retryable error finding, entry omitted", async () => {
  const httperr = new GitHubClientError("http", "GitHub API returned HTTP 502", { status: 502 });
  const m = new MockResolver({
    refs: { "octo/comp@v1": httperr },
    repos: { "octo/comp": { ownerId: 11, repoId: 12 } },
    manifests: { [`octo/comp@${A_SHA}`]: composite() },
  });
  const r = await resolveLockfile([wf("ci.yml", ["octo/comp@v1"])], m);
  const f = r.findings.find((x) => x.kind === "network")!;
  assert.equal(f.severity, "error");
  assert.equal(f.retryable, true);
  assert.ok(f.cause instanceof GitHubClientError);
  assert.ok(!r.lockfile.dependencies.has("octo/comp@v1"), "partial metadata is never written");
  assert.equal(r.ok, false);
});

test("action.yml 404 is a leaf, not an error (discovery.go `if yml == \"\"`)", async () => {
  // A repo whose ref resolves but which serves NO action.yml anywhere.
  const m = new MockResolver({
    refs: { "octo/manifestless@v2": B_SHA },
    repos: { "octo/manifestless": { ownerId: 51, repoId: 52 } },
    manifests: {},
  });
  const r = await resolveLockfile([wf("ci.yml", ["octo/manifestless@v2"])], m);
  assert.equal(r.findings.length, 0, JSON.stringify(r.findings));
  const e = r.lockfile.dependencies.get("octo/manifestless@v2")!;
  assert.equal(e.ref, "v2");
  assert.equal(e.commit, `sha1-${B_SHA}`);
  assert.equal(e.uses, undefined);
  assert.equal(r.ok, true);
});

test("invalid action.yml parses as a leaf with an invalid-action-yml warning (Go degrades silently)", async () => {
  const m = new MockResolver({
    refs: { "octo/comp@v1": A_SHA },
    repos: { "octo/comp": { ownerId: 11, repoId: 12 } },
    manifests: { [`octo/comp@${A_SHA}`]: "name: [unclosed\n" },
  });
  const r = await resolveLockfile([wf("ci.yml", ["octo/comp@v1"])], m);
  const f = r.findings.find((x) => x.kind === "invalid-action-yml")!;
  assert.equal(f.severity, "warning");
  const e = r.lockfile.dependencies.get("octo/comp@v1")!;
  assert.equal(e.uses, undefined, "leaf: no expansion from a malformed manifest");
  assert.equal(r.ok, true);
});

test("cycle back-edge: error finding, edge dropped, text still parses, no hang", async () => {
  const m = new MockResolver({
    refs: { "sec/a@v1": A_SHA, "sec/b@v1": B_SHA },
    repos: { "sec/a": { ownerId: 1, repoId: 2 }, "sec/b": { ownerId: 1, repoId: 3 } },
    manifests: {
      [`sec/a@${A_SHA}`]: composite("sec/b@v1"),
      [`sec/b@${B_SHA}`]: composite("sec/a@v1"),
    },
  });
  const r = await resolveLockfile([wf("ci.yml", ["sec/a@v1"])], m);
  const f = r.findings.find((x) => x.kind === "cycle")!;
  assert.equal(f.severity, "error");
  assert.equal(f.pinKey, "sec/a@v1");
  assert.equal(r.ok, false);
  // The BFS terminated (visited-set dedup) and the text parses — the reader
  // would throw LOCKFILE_USES_CYCLE if the back-edge survived.
  const parsed = parse(r.text);
  assert.ok(parsed.dependencies.size >= 1);
});

test("depth cap default policy: chain of 11 THROWS MaxDepthExceededError (explicit, never partial)", async () => {
  const chain: string[] = [];
  for (let i = 1; i <= 11; i++) chain.push(`cy/c${i}@r`);
  const refs: Record<string, string> = {};
  const repos: Record<string, RepoIdentity> = {};
  const manifests: Record<string, string> = {};
  const shas: string[] = [];
  for (let i = 1; i <= 11; i++) shas.push(`${String(i).repeat(39)}${i}`.slice(0, 40));
  for (let i = 0; i < chain.length; i++) {
    refs[chain[i]!] = shas[i]!;
    repos[`cy/c${i + 1}`] = { ownerId: 99, repoId: 100 + i };
    const next = i + 1 < chain.length ? chain[i + 1]! : undefined;
    manifests[`cy/c${i + 1}@${shas[i]}`] = next === undefined ? "name: e\n" : composite(next);
  }
  const m = new MockResolver({ refs, repos, manifests });
  await assert.rejects(
    resolveLockfile([wf("ci.yml", [chain[0]!])], m),
    (e) => {
      assert.ok(isMaxDepthExceededError(e), "typed guard");
      assert.equal(e.name, "MaxDepthExceededError");
      assert.equal(e.code, "GH_ACTION_LOCK_MAX_DEPTH_EXCEEDED");
      assert.equal(e.maxDepth, DEFAULT_MAX_RECURSION_DEPTH);
      assert.deepEqual(e.frontierPins, ["cy/c11@r"], "the unexpanded frontier is named");
      assert.match(e.message, /exceeded max depth 10/);
      return true;
    },
  );
});

test("depth cap at the Go name: raise the cap, deep chain resolves clean", async () => {
  const chain: string[] = [];
  for (let i = 1; i <= 11; i++) chain.push(`cy/c${i}@r`);
  const refs: Record<string, string> = {};
  const repos: Record<string, RepoIdentity> = {};
  const manifests: Record<string, string> = {};
  const shas: string[] = [];
  for (let i = 1; i <= 11; i++) shas.push(`${String(i).repeat(39)}${i}`.slice(0, 40));
  for (let i = 0; i < chain.length; i++) {
    refs[chain[i]!] = shas[i]!;
    repos[`cy/c${i + 1}`] = { ownerId: 99, repoId: 100 + i };
    const next = i + 1 < chain.length ? chain[i + 1]! : undefined;
    manifests[`cy/c${i + 1}@${shas[i]}`] = next === undefined ? "name: e\n" : composite(next);
  }
  const m = new MockResolver({ refs, repos, manifests });
  const r = await resolveLockfile([wf("ci.yml", [chain[0]!])], m, { maxDepth: 12 });
  assert.equal(r.lockfile.dependencies.size, 11, "raising the cap is the configured-okay path");
  assert.ok(!r.findings.some((f) => f.kind === "max-depth-exceeded"));
});

test("depth cap at the Go default: chain of 11 trips once at depth 10 (finding mode)", async () => {
  // c1 → c2 → … → c11: waves 0..9 resolve c1..c10; c11 is the frontier.
  const chain: string[] = [];
  for (let i = 1; i <= 11; i++) chain.push(`cy/c${i}@r`);
  const refs: Record<string, string> = {};
  const repos: Record<string, RepoIdentity> = {};
  const manifests: Record<string, string> = {};
  const shas: string[] = [];
  for (let i = 1; i <= 11; i++) shas.push(`${String(i).repeat(39)}${i}`.slice(0, 40));
  for (let i = 0; i < chain.length; i++) {
    refs[chain[i]!] = shas[i]!;
    repos[`cy/c${i + 1}`] = { ownerId: 99, repoId: 100 + i };
    const next = i + 1 < chain.length ? chain[i + 1]! : undefined;
    manifests[`cy/c${i + 1}@${shas[i]}`] = next === undefined ? "name: e\n" : composite(next);
  }
  const m = new MockResolver({ refs, repos, manifests });
  const warnings = await captureWarnings(async () => {
    const r = await resolveLockfile([wf("ci.yml", [chain[0]!])], m, { onMaxDepthExceeded: "finding" });
    const f = r.findings.find((x) => x.kind === "max-depth-exceeded")!;
    assert.equal(f.severity, "warning");
    assert.equal(f.pinKey, "cy/c11@r");
    assert.match(f.message, /exceeded max depth 10/);
    assert.equal(r.ok, true, "depth warnings alone keep ok true");
    assert.equal(r.lockfile.dependencies.size, 10, "c1..c10 resolved");
  });
  assert.equal(warnings.length, 1, "one emitWarning per run");
  assert.equal((warnings[0]!.options as { code: string }).code, MAX_DEPTH_EXCEEDED_WARNING_CODE);
  assert.equal((warnings[0]!.options as { type: string }).type, MAX_DEPTH_EXCEEDED_WARNING_TYPE);
  assert.match(String(warnings[0]!.message), /max depth 10 at cy\/c11@r/);
});

test("shallow opts.maxDepth trips the same dual warning earlier (finding mode)", async () => {
  const refs: Record<string, string> = { "cy/c1@r": A_SHA, "cy/c2@r": B_SHA, "cy/c3@r": C_SHA };
  const repos: Record<string, RepoIdentity> = {
    "cy/c1": { ownerId: 1, repoId: 1 },
    "cy/c2": { ownerId: 1, repoId: 2 },
    "cy/c3": { ownerId: 1, repoId: 3 },
  };
  const manifests: Record<string, string> = {
    [`cy/c1@${A_SHA}`]: composite("cy/c2@r"),
    [`cy/c2@${B_SHA}`]: composite("cy/c3@r"),
    [`cy/c3@${C_SHA}`]: "name: node\nruns:\n  using: node20\n",
  };
  const m = new MockResolver({ refs, repos, manifests });
  const warnings = await captureWarnings(async () => {
    const r = await resolveLockfile([wf("ci.yml", ["cy/c1@r"])], m, { maxDepth: 2, onMaxDepthExceeded: "finding" });
    const f = r.findings.find((x) => x.kind === "max-depth-exceeded")!;
    assert.equal(f.pinKey, "cy/c3@r", "wave 0 (c1) and 1 (c2) resolve; c3 is the frontier");
    assert.match(f.message, /exceeded max depth 2 at cy\/c3@r/);
    assert.ok(r.lockfile.dependencies.has("cy/c2@r"));
    assert.ok(!r.lockfile.dependencies.has("cy/c3@r"), "entries beyond the cap are omitted");
  });
  assert.equal(warnings.length, 1);
});

test("deep-but-under-cap DAG does not warn (DEFAULT_MAX_RECURSION_DEPTH ported)", async () => {
  assert.equal(DEFAULT_MAX_RECURSION_DEPTH, 10);
  const refs: Record<string, string> = {};
  const repos: Record<string, RepoIdentity> = {};
  const manifests: Record<string, string> = {};
  const N = 10;
  const shas: string[] = [];
  for (let i = 0; i < N; i++) shas.push(`${String(i + 1).repeat(39)}${String(i + 1)}`.slice(0, 40));
  for (let i = 0; i < N; i++) {
    refs[`cy/c${i}@r`] = shas[i]!;
    repos[`cy/c${i}`] = { ownerId: 1, repoId: i + 1 };
    const next = i + 1 < N ? `cy/c${i + 1}@r` : undefined;
    manifests[`cy/c${i}@${shas[i]}`] = next === undefined ? "name: e\n" : composite(next);
  }
  const m = new MockResolver({ refs, repos, manifests });
  const warnings = await captureWarnings(async () => {
    const r = await resolveLockfile([wf("ci.yml", ["cy/c0@r"])], m);
    assert.ok(!r.findings.some((f) => f.kind === "max-depth-exceeded"));
    assert.equal(r.lockfile.dependencies.size, N, `chain of ${N} fully resolved (waves 0..9)`);
    assert.equal(r.ok, true);
  });
  assert.equal(warnings.length, 0);
});

test("determinism: reversed completion latencies produce byte-identical text and findings", async () => {
  const flows = [wf(".github/workflows/ci.yml", ["octo/comp@v1", "actions/leaf@v5"]), wf("release.yml", ["octo/nested@v2"])];
  // Shuffle pass: later requests resolve EARLIER (a $12ms→0ms countdown).
  let countdown = 12;
  const m2 = dagResolver({
    delay: () => {
      const ms = countdown > 0 ? countdown : 0;
      countdown -= 2;
      return new Promise<void>((resolve_) => setTimeout(resolve_, ms));
    },
  });
  const [a, b] = await Promise.all([
    resolveLockfile(flows, dagResolver()),
    resolveLockfile(flows, m2),
  ]);
  assert.equal(a.text, b.text);
  assert.deepEqual(a.findings, b.findings);
  assert.deepEqual(a.lockfile.workflows.get("release.yml"), ["octo/nested@v2"]);
});

test("workflow-level classification: local/docker/expression skipped; malformed and $/…@ref are errors", async () => {
  const r = await resolveLockfile(
    [wf("ci.yml", [
      "./local-action",
      "./.github/workflows/local.yml",
      "docker://alpine:3.20",
      "${{ matrix.action }}",
      "$/actions/self",
      "$/actions/self@v2",
      "just-an-action-name",
      "a/b/c@d@e",
    ])],
    Object.assign(new MockResolver({ refs: {}, repos: {}, manifests: {} }), {
      readLocalActionYml: async () => "runs:\n  using: node20\n",
    }),
  );
  const byKind = r.findings.map((f) => [f.kind, f.message]);
  // Findings are sorted by (workflowPath, pinKey, kind); the two invalid-uses
  // keep their encounter order under the kind sort.
  assert.deepEqual(byKind, [
    ["invalid-self-repository-ref", "self repository actions must not carry an @ref: $/actions/self@v2"],
    ["invalid-uses", "uses: just-an-action-name is not an action reference the Actions backend accepts"],
    ["invalid-uses", "uses: a/b/c@d@e has more than one @; the Actions backend expects {owner}/{repo}[/path]@ref"],
  ]);
  assert.equal(r.ok, false);
  assert.equal(r.lockfile.dependencies.size, 0);
  assert.ok(r.text.includes("ci.yml': []"), "a workflow with nothing lockable records an empty list");
});

test("composite-internal classification: $/…@ref invalid, expressions/docker skipped, reusable-in-step invalid", async () => {
  const m = dagResolver();
  const manifest = composite(
    "$/self/sub@v4",
    "docker://alpine:3.20",
    "${{ env.X }}",
    "octo/other/.github/workflows/x.yml@v9",
    "garbage-entry",
  );
  m.fetchActionYml = async () => manifest; // every fetch returns this
  const r = await resolveLockfile([wf("ci.yml", [DAG_USES])], m);
  const kinds = r.findings.map((f) => [f.kind, f.severity] as const).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  // Three invalid uses never skip; docker/expression do. /self/sub@v4 is a
  // forbidden self-repository ref.
  assert.deepEqual(kinds, [
    ["invalid-uses", "error"],
    ["invalid-uses", "error"],
    ["invalid-self-repository-ref", "error"],
  ].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  const inc = r.findings.filter((f) => f.kind === "invalid-uses").map((f) => f.message);
  assert.ok(inc.some((msg) => msg.includes("reusable workflow")));
  assert.ok(inc.some((msg) => msg.includes("not an action reference")));
  assert.equal(r.ok, false);
});

test("sub-action path visits its own manifest and unions remote uses onto the parent entry", async () => {
  const m2 = new MockResolver({
    refs: { "actions/cache@v4": A_SHA, "actions/leaf@v5": C_SHA },
    repos: { "actions/cache": { ownerId: 31, repoId: 32 }, "actions/leaf": { ownerId: 21, repoId: 22 } },
    manifests: {
      // Root manifest references ./save — skipped (CompositeLocalPath);
      // the SUB-action path (actions/cache/save@v4) has its own manifest
      // with a remote use.
      [`actions/cache@${A_SHA}`]: composite("./save"),
      [`actions/cache/save@${A_SHA}`]: composite("actions/leaf@v5"),
      [`actions/leaf@${C_SHA}`]: "name: leaf\nruns:\n  using: node20\n",
    },
  });
  const r = await resolveLockfile([wf("ci.yml", ["actions/cache/save@v4"])], m2);
  const e = r.lockfile.dependencies.get("actions/cache@v4")!;
  assert.deepEqual(e.uses, ["actions/leaf@v5"], "the sub-action's remote uses land on the collapsed entry");
  assert.deepEqual(r.lockfile.workflows.get("ci.yml"), ["actions/cache@v4"], "pin key drops the sub-path");
});

test("workflows with no lockable uses record empty lists; repeated paths merge", async () => {
  const r = await resolveLockfile(
    [wf("a.yml", []), wf("a.yml", ["getter@x"])],
    new MockResolver({ refs: {}, repos: {}, manifests: {} }),
  );
  assert.deepEqual(r.lockfile.workflows.get("a.yml"), []);
});

test("local composite dependencies are added to EACH caller's own workflow pin list", async () => {
  const checkout = `actions/checkout@${A_SHA}`;
  const setupBun = `oven-sh/setup-bun@${B_SHA}`;
  const localUses = wf(".github/workflows/ci.yml", [checkout, "./.github/actions/setup-deps"]);
  const directUses = wf(".github/workflows/other.yml", [setupBun]);
  const localManifest =
    "name: setup-deps\nruns:\n  using: composite\n  steps:\n" +
    `    - uses: ${setupBun}\n`;
  const readLocalActionYml = async (path: string, workflowPath: string): Promise<string | undefined> => {
    assert.equal(path, ".github/actions/setup-deps");
    assert.equal(workflowPath, ".github/workflows/ci.yml");
    return localManifest;
  };
  const resolver = Object.assign(new MockResolver({
    refs: { [checkout]: A_SHA, [setupBun]: B_SHA },
    repos: {
      "actions/checkout": { ownerId: 1, repoId: 2 },
      "oven-sh/setup-bun": { ownerId: 3, repoId: 4 },
    },
    tags: { [checkout]: "v5.0.0", [setupBun]: "v2.2.0" },
  }), { readLocalActionYml });

  const r = await resolveLockfile([localUses, directUses], resolver);
  assert.equal(r.ok, true, JSON.stringify(r.findings));
  assert.deepEqual(
    r.lockfile.workflows.get(".github/workflows/ci.yml"),
    [checkout, setupBun],
    "the local-composite caller includes the transitive pin even though another workflow uses it directly",
  );
  assert.deepEqual(r.lockfile.workflows.get(".github/workflows/other.yml"), [setupBun]);
  assert.equal(r.lockfile.dependencies.get(setupBun)?.ref, "v2.2.0");
  assert.equal(r.lockfile.dependencies.get(setupBun)?.commit, `sha1-${B_SHA}`);

  const verified = await verifyLocalCoverageWithLocalActions(
    parse(r.text),
    [localUses, directUses],
    { readLocalActionYml },
  );
  assert.equal(verified.ok, true, JSON.stringify(verified.findings));
});

test("expanded local coverage catches a pin omitted from the local-composite caller", async () => {
  const checkout = `actions/checkout@${A_SHA}`;
  const setupBun = `oven-sh/setup-bun@${B_SHA}`;
  const resolver = new MockResolver({
    refs: { [checkout]: A_SHA },
    repos: { "actions/checkout": { ownerId: 1, repoId: 2 } },
    tags: { [checkout]: "v5.0.0" },
  });
  const generated = await resolveLockfile(
    [wf(".github/workflows/ci.yml", [checkout])],
    resolver,
  );
  const result = await verifyLocalCoverageWithLocalActions(
    generated.lockfile,
    [wf(".github/workflows/ci.yml", [checkout, "./.github/actions/setup-deps"])],
    {
      readLocalActionYml: async () =>
        `runs:\n  using: composite\n  steps:\n    - uses: ${setupBun}\n`,
    },
  );
  assert.equal(result.ok, false);
  const missing = result.findings.find((finding) =>
    finding.kind === "not-pinned" && finding.message.includes("oven-sh/setup-bun"),
  );
  assert.ok(missing, JSON.stringify(result.findings));
  assert.equal(missing.severity, "error");
});

test("nested local composites recurse from workspace root and local cycles close with a warning", async () => {
  const manifests: Record<string, string> = {
    ".github/actions/outer":
      "runs:\n  using: composite\n  steps:\n    - uses: ./nested/inner\n    - uses: ./.github/actions/outer\n",
    "nested/inner":
      "runs:\n  using: composite\n  steps:\n    - uses: actions/leaf@v5\n",
  };
  const reads: string[] = [];
  const resolver = Object.assign(new MockResolver({
    refs: { "actions/leaf@v5": C_SHA },
    repos: { "actions/leaf": { ownerId: 21, repoId: 22 } },
  }), {
    readLocalActionYml: async (path: string) => {
      reads.push(path);
      return manifests[path];
    },
  });
  const r = await resolveLockfile(
    [wf("ci.yml", ["./.github/actions/outer"])],
    resolver,
  );
  assert.equal(r.ok, true, JSON.stringify(r.findings));
  assert.deepEqual(reads, [".github/actions/outer", "nested/inner"]);
  assert.deepEqual(r.lockfile.workflows.get("ci.yml"), ["actions/leaf@v5"]);
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0]?.kind, "cycle");
  assert.match(r.findings[0]?.message ?? "", /local composite action cycle/);
});

test("nested local composites honor MaxDepthExceededError rather than emitting partial coverage", async () => {
  const resolver = Object.assign(new MockResolver({}), {
    readLocalActionYml: async (path: string) =>
      path === "a"
        ? "runs:\n  using: composite\n  steps:\n    - uses: ./b\n"
        : "runs:\n  using: composite\n  steps:\n    - uses: actions/leaf@v5\n",
  });
  await assert.rejects(
    resolveLockfile([wf("ci.yml", ["./a"])], resolver, { maxDepth: 1 }),
    (error: unknown) => {
      assert.ok(isMaxDepthExceededError(error));
      assert.equal(error.maxDepth, 1);
      assert.deepEqual(error.frontierPins, ["./b"]);
      return true;
    },
  );
});

test("a local action without a reader or manifest is an explicit generation error", async () => {
  const withoutReader = await resolveLockfile(
    [wf("ci.yml", ["./local"])],
    new MockResolver({}),
  );
  assert.equal(withoutReader.ok, false);
  assert.equal(withoutReader.findings[0]?.kind, "local-action-unresolved");
  assert.match(withoutReader.findings[0]?.message ?? "", /no readLocalActionYml hook/);

  const checkoutPrefix = await resolveLockfile(
    [wf("ci.yml", ["./tooling/.github/actions/foo"])],
    Object.assign(new MockResolver({}), { readLocalActionYml: async () => undefined }),
  );
  assert.equal(checkoutPrefix.ok, false);
  assert.equal(checkoutPrefix.findings[0]?.kind, "local-action-unresolved");
  assert.match(checkoutPrefix.findings[0]?.remediation ?? "", /actions\/checkout with\.path prefix/);
});
