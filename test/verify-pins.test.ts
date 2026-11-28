/** Offline tests for verifyPins against a fake GitHubClient. */
import assert from "node:assert/strict";
import { test } from "node:test";

import { verifyPins, type Action, type GitHubClient, type Lockfile, type ResolvedRef, type RepoIdentity } from "../src/index.ts";

const A_SHA = "34e114876b0b11c390a56381ad16ebd13914f8d5";
const B_SHA = "de0fac2e4500dabe0009e67214ff5f5447ce83dd";
const SHORT_A = "34e114876b0b";
const SHORT_B = "de0fac2e4500";

/** Build an in-memory lockfile. */
function lf(deps: Record<string, Action>): Lockfile {
  return { version: "v0.0.3", dependencies: new Map(Object.entries(deps)), workflows: new Map() };
}

/** A complete entry: tag ref, digest, ids. */
function pin(ref: string, commit = A_SHA, owner = 1, repo = 2): Action {
  return { ref, commit: `sha1-${commit}`, owner_id: owner, repo_id: repo };
}

/**
 * Scriptable GitHubClient: `refs` maps "owner/repo@ref" to a commit or
 * undefined (not found); `repos` maps "owner/repo" to an identity,
 * undefined (gone), or an Error to throw. Counts calls and concurrent
 * in-flight checks.
 */
class FakeClient implements GitHubClient {
  readonly calls: string[] = [];
  identityCalls: number = 0;
  maxInFlight = 0;
  private inFlight = 0;

  private readonly refs: Record<string, string | undefined>;
  private readonly repos: Record<string, RepoIdentity | undefined | Error>;
  private readonly delay: (ms: number) => Promise<void>;

  constructor(
    refs: Record<string, string | undefined> = {},
    repos: Record<string, RepoIdentity | undefined | Error> = {},
    delay: (ms: number) => Promise<void> = () => Promise.resolve(),
  ) {
    // No parameter properties — erasable TypeScript syntax only.
    this.refs = refs;
    this.repos = repos;
    this.delay = delay;
  }

  async resolveRef(owner: string, repo: string, ref: string): Promise<ResolvedRef | undefined> {
    this.calls.push(`ref ${owner}/${repo}@${ref}`);
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    await this.delay(0);
    this.inFlight--;
    const hit = this.refs[`${owner}/${repo}@${ref}`];
    if (hit === undefined) return undefined;
    return { commit: hit, kind: /^[0-9a-fA-F]{40,64}$/.test(ref) ? "sha" : "branch" };
  }

  async repoIdentity(owner: string, repo: string): Promise<RepoIdentity | undefined> {
    this.calls.push(`repo ${owner}/${repo}`);
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    await this.delay(0);
    this.inFlight--;
    this.identityCalls++;
    const hit = this.repos[`${owner}/${repo}`];
    if (hit instanceof Error) throw hit;
    return hit;
  }
}

test("clean lockfile: every pin resolves to the recorded commit and identity", async () => {
  const lock = lf({
    "actions/checkout@v4": pin("v4"),
    "actions/cache@v4": pin("v4"),
    [`sha-owner/repo@${A_SHA}`]: pin(A_SHA, A_SHA, 9, 9),
  });
  const client = new FakeClient(
    {
      "actions/checkout@v4": A_SHA,
      "actions/cache@v4": A_SHA,
      [`sha-owner/repo@${A_SHA}`]: A_SHA,
    },
    {
      "actions/checkout": { ownerId: 1, repoId: 2 },
      "actions/cache": { ownerId: 1, repoId: 2 },
      "sha-owner/repo": { ownerId: 9, repoId: 9 },
    },
  );
  const r = await verifyPins(lock, client);
  assert.deepEqual(r.findings, []);
  assert.equal(r.ok, true);
  // digest comparison is hex case-insensitive on both sides
  const upperLock = lf({ "mixed/case@v4": { ...pin("v4"), commit: `sha1-${A_SHA.toUpperCase()}` } });
  const upperClient = new FakeClient({ "mixed/case@v4": A_SHA.toUpperCase() }, { "mixed/case": { ownerId: 1, repoId: 2 } });
  const r2 = await verifyPins(upperLock, upperClient);
  assert.deepEqual(r2.findings, []);
  assert.equal(r2.ok, true);
});

test("moved tag: symbolic ref resolves elsewhere — warning, ref-moved", async () => {
  const lock = lf({ "actions/checkout@v4": pin("v4"), "actions/cache@v4": pin("v4") });
  const client = new FakeClient(
    { "actions/checkout@v4": B_SHA, "actions/cache@v4": A_SHA },
    { "actions/checkout": { ownerId: 1, repoId: 2 }, "actions/cache": { ownerId: 1, repoId: 2 } },
  );
  const r = await verifyPins(lock, client);
  assert.deepEqual(
    r.findings.map((f) => [f.pinKey, f.kind, f.severity]),
    [["actions/checkout@v4", "moved-ref", "warning"]],
  );
  assert.equal(
    r.findings[0]!.message,
    `ref v4 now resolves to ${SHORT_B}, lockfile pins ${SHORT_A}`,
  );
  assert.equal(r.findings[0]!.actual, B_SHA);
  assert.equal(r.findings[0]!.expected, A_SHA);
  assert.equal(r.findings[0]!.remediation, "run `gh actions-lock --relock` to refresh the lock entry");
  assert.equal(r.ok, true); // a (known) moved ref alone is a warning per Go
});

test("full-SHA keys: existence + digest — mismatch is an error commit-mismatch", async () => {
  const key = `sha-owner/repo@${A_SHA}`;
  // The entry key and its recorded digest agree on commit A_SHA.
  const lock = lf({ [key]: pin(A_SHA, A_SHA, 3, 4) });

  const good = new FakeClient({ [key]: A_SHA }, { "sha-owner/repo": { ownerId: 3, repoId: 4 } });
  assert.deepEqual((await verifyPins(lock, good)).findings, []);

  // The SHA resolves — but to another commit: commit-mismatch, an error.
  const bad = new FakeClient({ [key]: B_SHA }, { "sha-owner/repo": { ownerId: 3, repoId: 4 } });
  const r = await verifyPins(lock, bad);
  assert.deepEqual(
    r.findings.map((f) => [f.pinKey, f.kind, f.severity]),
    [[key, "commit-mismatch", "error"]],
  );
  assert.equal(r.ok, false);
  assert.equal(r.findings[0]!.message, `pin ${key} names commit ${SHORT_A} but it resolves to ${SHORT_B}`);
});

test("transfer: changed repo_id is an error, changed owner_id alone a warning", async () => {
  const replaced = lf({ "owner/repo@v4": pin("v4", A_SHA, 1, 2) });
  const movedName = new FakeClient({ "owner/repo@v4": A_SHA }, { "owner/repo": { ownerId: 1, repoId: 999 } });
  const r1 = await verifyPins(replaced, movedName);
  assert.deepEqual(
    r1.findings.map((f) => [f.pinKey, f.kind, f.severity]),
    [["owner/repo@v4", "transfer", "error"]],
  );
  assert.equal(
    r1.findings[0]!.message,
    "owner/repo now resolves to a different repository than the one locked (repo ID 999, locked 2)",
  );
  assert.equal(r1.ok, false);

  const ownerMoved = lf({ "owner/repo@v4": pin("v4", A_SHA, 1, 2) });
  const orgMoved = new FakeClient({ "owner/repo@v4": A_SHA }, { "owner/repo": { ownerId: 42, repoId: 2 } });
  const r2 = await verifyPins(ownerMoved, orgMoved);
  assert.deepEqual(
    r2.findings.map((f) => [f.pinKey, f.kind, f.severity]),
    [["owner/repo@v4", "transfer", "warning"]],
  );
  assert.match(r2.findings[0]!.message, /was transferred to a different owner \(owner ID 42, locked 1\)/);
  assert.equal(r2.ok, true);
});

test("unresolvable: ref missing in a readable repo vs the repo gone", async () => {
  const lock = lf({ "owner/repo@v4": pin("v4") });

  const refGone = new FakeClient({ "owner/repo@v4": undefined }, { "owner/repo": { ownerId: 1, repoId: 2 } });
  const r1 = await verifyPins(lock, refGone);
  assert.deepEqual(
    r1.findings.map((f) => [f.pinKey, f.kind, f.severity, f.message]),
    [["owner/repo@v4", "unresolvable", "error", "ref v4 does not exist in owner/repo"]],
  );
  assert.equal(r1.findings[0]!.remediation, "point `uses:` at a tag or branch that exists in owner/repo");

  const repoGone = new FakeClient({ "owner/repo@v4": undefined }, { "owner/repo": undefined });
  const r2 = await verifyPins(lock, repoGone);
  assert.deepEqual(
    r2.findings.map((f) => [f.pinKey, f.kind, f.severity, f.message]),
    [["owner/repo@v4", "unresolvable", "error", "owner/repo is missing or not visible to this token"]],
  );
  assert.equal(r2.ok, false);
});

test("unresolvable: a missing SHA names the commit, like MissingRef does", async () => {
  const key = `sha-owner/repo@${A_SHA}`;
  const lock = lf({ [key]: pin(A_SHA, A_SHA) });
  const client = new FakeClient({ [`sha-owner/repo@${A_SHA}`]: undefined }, { "sha-owner/repo": { ownerId: 1, repoId: 2 } });
  const r = await verifyPins(lock, client);
  assert.equal(
    r.findings[0]!.message,
    `commit ${SHORT_A} does not exist or is not reachable in sha-owner/repo`,
  );
  assert.equal(r.findings[0]!.kind, "unresolvable");
  assert.equal(r.ok, false);
});

test("unresolvable without ids recorded: no identity request is spent on a missing ref", async () => {
  const lock = lf({ "owner/repo@v4": { ref: "v4", commit: `sha1-${A_SHA}` } });
  const client = new FakeClient({ "owner/repo@v4": undefined }, { "owner/repo": undefined });
  const r = await verifyPins(lock, client);
  assert.deepEqual(
    r.findings.map((f) => f.kind),
    ["unresolvable"],
  );
  assert.equal(client.identityCalls, 1); // spent once to distinguish repo-gone
});

test("transport errors produce retryable unresolvable findings", async () => {
  const lock = lf({
    "owner/refthrow@v4": pin("v4"),
    "owner/idthrow@v4": pin("v4"),
  });
  const client = new FakeClient(
    { "owner/refthrow@v4": A_SHA, "owner/idthrow@v4": A_SHA },
    {
      "owner/refthrow": { ownerId: 1, repoId: 2 },
      "owner/idthrow": new Error("SSO required"),
    },
  );
  // First entry: resolveRef itself rejects (override after construction).
  const baseResolve = client.resolveRef.bind(client);
  client.resolveRef = async (owner: string, repo: string, ref: string) => {
    if (owner === "owner" && repo === "refthrow") throw new Error("bad gateway");
    return baseResolve(owner, repo, ref);
  };
  const r = await verifyPins(lock, client);
  assert.deepEqual(
    r.findings.map((f) => [f.pinKey, f.kind, f.retryable]),
    [
      ["owner/refthrow@v4", "unresolvable", true],
      ["owner/idthrow@v4", "unresolvable", true],
    ],
  );
  assert.ok(r.findings[0]!.message.includes("could not verify locked owner/refthrow@v4"));
  assert.ok(r.findings[1]!.message.includes("could not verify repository identity of owner/idthrow"));
});

test("entries without recorded ids skip the identity check; without commit skip the digest", async () => {
  const lock = lf({ "owner/noid@v4": { ref: "v4" } });
  const client = new FakeClient({ "owner/noid@v4": B_SHA });
  const r = await verifyPins(lock, client);
  assert.deepEqual(r.findings, []);
  assert.equal(client.identityCalls, 0);

  const noDigest = lf({ "owner/noaddr@v4": { ref: "v4", owner_id: 1, repo_id: 2 } });
  const client2 = new FakeClient({ "owner/noaddr@v4": B_SHA }, { "owner/noaddr": { ownerId: 1, repoId: 2 } });
  const r2 = await verifyPins(noDigest, client2);
  assert.deepEqual(r2.findings, []);
});

test("a ref that exists but peels to no commit is unresolvable", async () => {
  const lock = lf({ "owner/repo@v4": pin("v4") });
  const client = new FakeClient({ "owner/repo@v4": "" }, { "owner/repo": { ownerId: 1, repoId: 2 } });
  const r = await verifyPins(lock, client);
  assert.deepEqual(
    r.findings.map((f) => [f.kind, f.severity]),
    [["unresolvable", "error"]],
  );
  assert.equal(r.findings[0]!.message, "ref v4 of owner/repo does not point at a commit; the Actions backend will reject this pin");
});

test("concurrency is capped and findings keep the lockfile's entry order", async () => {
  const deps: Record<string, Action> = {};
  for (let i = 0; i < 20; i++) {
    deps[`team/repo${i}@v4`] = pin("v4", A_SHA);
  }
  const lock = lf(deps); // insertion order = repo0, repo1, ... repo19
  const refs: Record<string, string | undefined> = {};
  const repos: Record<string, RepoIdentity | undefined> = {};
  for (let i = 0; i < 20; i++) {
    // Reverse completion order: later entries answer first.
    const back = 19 - i;
    refs[`team/repo${back}@v4`] = back % 2 === 0 ? B_SHA : A_SHA;
    repos[`team/repo${back}`] = { ownerId: 1, repoId: 2 };
  }
  const client = new FakeClient(refs, repos, (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const r = await verifyPins(lock, client, { concurrency: 5 });

  assert.equal(client.maxInFlight, 5); // the cap held exactly
  const moved = r.findings.filter((f) => f.kind === "moved-ref");
  assert.equal(moved.length, 10);
  assert.deepEqual(
    moved.map((f) => f.pinKey),
    [...lock.dependencies.keys()].filter((k) => Number(/repo(\d+)@v4$/.exec(k)![1]) % 2 === 0),
  );
  assert.equal(r.ok, true);
});

test("identity is requested once per repository, shared across entries", async () => {
  const lock = lf({
    "team/one@v1": pin("v1"),
    "team/one@v2": pin("v2"),
    "team/two@v1": pin("v1"),
  });
  const client = new FakeClient(
    { "team/one@v1": A_SHA, "team/one@v2": A_SHA, "team/two@v1": A_SHA },
    { "team/one": { ownerId: 1, repoId: 2 }, "team/two": { ownerId: 1, repoId: 2 } },
  );
  const r = await verifyPins(lock, client, { concurrency: 3 });
  assert.deepEqual(r.findings, []);
  assert.equal(client.identityCalls, 2);
});

test("verifyPins returns a Promise of a fully determined result", async () => {
  const lock = lf({ "owner/repo@v4": pin("v4") });
  const p = verifyPins(lock, new FakeClient({ "owner/repo@v4": A_SHA }, { "owner/repo": { ownerId: 1, repoId: 2 } }));
  assert.ok(p instanceof Promise);
  const r = await p;
  assert.deepEqual(r.findings, []);
  assert.equal(r.ok, true);
});
