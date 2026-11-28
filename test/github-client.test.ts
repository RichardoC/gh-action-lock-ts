/** Offline tests for the FetchGitHubClient REST transport (fake injected fetch). */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEFAULT_GITHUB_API_BASE_URL,
  FetchGitHubClient,
  GitHubClientError,
  type FetchGitHubClientOptions,
  type GitHubClient,
} from "../src/index.ts";

const A_SHA = "34e114876b0b11c390a56381ad16ebd13914f8d5";
const B_SHA = "de0fac2e4500dabe0009e67214ff5f5447ce83dd";
const TAG_OBJ_SHA = "aaaa04354a3d1024f23e18a4b28a2a53ac65d7a0";

/** One recorded fetch call. */
interface Call {
  url: string;
  init?: RequestInit;
}

/**
 * Scriptable fetch: the first route whose URL substring matches replies.
 * Unmatched URLs and route statuses 404/422 answer not-found; other
 * non-2xx statuses flow through as errors; status >= 500 with no JSON.
 */
function routeFetch(
  routes: Record<string, { status?: number; body?: unknown }>,
  calls: Call[] = [],
): typeof fetch {
  return (async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const href = String(url);
    for (const [needle, route] of Object.entries(routes)) {
      if (!href.includes(needle)) continue;
      const status = route.status ?? 200;
      if (status === 404 || status === 422) return new Response("", { status });
      if (status >= 400) return new Response("boom", { status });
      return Response.json(route.body ?? {}, { status });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;
}

/** Assert the standard REST headers went out on call. */
function assertHeaders(call: Call | undefined, opts: FetchGitHubClientOptions): void {
  assert.ok(call, "fetch was called");
  const headers = (call.init?.headers ?? {}) as Record<string, string>;
  assert.equal(headers.Accept, "application/vnd.github+json");
  assert.equal(headers["X-GitHub-Api-Version"], "2022-11-28");
  if (opts.token !== undefined) assert.equal(headers.Authorization, `Bearer ${opts.token}`);
  else assert.equal(headers.Authorization, undefined);
  assert.equal(call.init?.method, "GET");
}

test("resolves a lightweight tag via git/ref, tags before branches", async () => {
  const calls: Call[] = [];
  const fetchImpl = routeFetch({ "/git/ref/tags/v4": { body: { ref: "refs/tags/v4", object: { sha: A_SHA, type: "commit" } } } }, calls);
  const opts: FetchGitHubClientOptions = { token: "tok", fetchImpl };
  const c = new FetchGitHubClient(opts);

  assert.deepEqual(await c.resolveRef("actions", "checkout", "v4"), { commit: A_SHA, kind: "tag" });
  assert.equal(calls.length, 1); // an existing tag never falls through to heads
  assert.equal(calls[0]!.url, "https://api.github.com/repos/actions/checkout/git/ref/tags/v4");
  assertHeaders(calls[0], opts);
});

test("resolves a branch; slash-bearing names keep the slashes as separators", async () => {
  const calls: Call[] = [];
  const fetchImpl = routeFetch(
    {
      "/git/ref/tags/releases/v4": { status: 404 },
      "/git/ref/heads/releases/v4": { body: { ref: "refs/heads/releases/v4", object: { sha: B_SHA, type: "commit" } } },
    },
    calls,
  );
  const c = new FetchGitHubClient({ fetchImpl });

  assert.deepEqual(await c.resolveRef("org", "repo", "releases/v4"), { commit: B_SHA, kind: "branch" });
  assert.deepEqual(
    calls.map((x) => (x.url.split("/").slice(-5) as string[]).join("/")),
    ["git/ref/tags/releases/v4", "git/ref/heads/releases/v4"],
  );
});

test("annotated tags peel through the commits API", async () => {
  const calls: Call[] = [];
  const fetchImpl = routeFetch(
    {
      "/git/ref/tags/v4": { body: { ref: "refs/tags/v4", object: { sha: TAG_OBJ_SHA, type: "tag" } } },
      "/commits/refs%2Ftags%2Fv4": { body: { sha: A_SHA } },
    },
    calls,
  );
  const c = new FetchGitHubClient({ fetchImpl });

  assert.deepEqual(await c.resolveRef("actions", "checkout", "v4"), { commit: A_SHA, kind: "tag" });
  assert.equal(calls.length, 2);
  assert.ok(calls[1]!.url.endsWith("/repos/actions/checkout/commits/refs%2Ftags%2Fv4"));
});

test("full SHAs resolve through the commits API as kind sha", async () => {
  const calls: Call[] = [];
  const fetchImpl = routeFetch({ [`/commits/${A_SHA}`]: { body: { sha: A_SHA } } }, calls);
  const c = new FetchGitHubClient({ fetchImpl });

  assert.deepEqual(await c.resolveRef("actions", "checkout", A_SHA), { commit: A_SHA, kind: "sha" });
  assert.equal(calls.length, 1);
  assert.ok(calls[0]!.url.startsWith("https://api.github.com/repos/actions/checkout/commits/34e1"));
});

test("an existing tag wins even when it peels to no commit", async () => {
  const calls: Call[] = [];
  const fetchImpl = routeFetch(
    { "/git/ref/tags/v4": { body: { ref: "refs/tags/v4", object: { sha: TAG_OBJ_SHA, type: "tree" } } } },
    calls,
  );
  const c = new FetchGitHubClient({ fetchImpl });

  assert.deepEqual(await c.resolveRef("o", "r", "v4"), { commit: "", kind: "tag" });
  assert.equal(calls.length, 1); // heads are never asked
});

test("404 and 422 mean not-found (undefined), never an error", async () => {
  for (const status of [404, 422]) {
    const c = new FetchGitHubClient({
      fetchImpl: routeFetch({ "/git/ref/": { status }, "/commits/": { status }, "/repos/o/r": { status } }),
    });
    assert.equal(await c.resolveRef("o", "r", "v4"), undefined);
    assert.equal(await c.resolveRef("o", "r", A_SHA), undefined);
    assert.equal(await c.repoIdentity("o", "r"), undefined);
  }
});

test("a git/ref answer that names another ref does not count as found", async () => {
  const fetchImpl = routeFetch({
    "/git/ref/tags/v4": { status: 404 },
    "/git/ref/heads/v4": { body: { ref: "refs/heads/v4-hotfix", object: { sha: A_SHA, type: "commit" } } },
  });
  const c = new FetchGitHubClient({ fetchImpl });
  assert.equal(await c.resolveRef("o", "r", "v4"), undefined);
});

test("refs the backend refuses are never looked up; refs/ names just never resolve", async () => {
  const calls: Call[] = [];
  const c = new FetchGitHubClient({ fetchImpl: routeFetch({}, calls) });

  assert.equal(await c.resolveRef("o", "r", "main~1"), undefined); // revision syntax
  assert.equal(await c.resolveRef("o", "r", "v1.0.0-g1234abcd"), undefined); // git describe shape
  assert.equal(calls.length, 0); // zero requests — the name was refused, not missing

  // A refs/ name IS looked up (as refs/tags/refs/…), and simply never resolves.
  assert.equal(await c.resolveRef("o", "r", "refs/tags/v4"), undefined);
  assert.equal(calls.length, 2);
});

test("repoIdentity returns the ids; zero or non-numeric ids are a typed error", async () => {
  const calls: Call[] = [];
  const opts: FetchGitHubClientOptions = {
    token: "tok",
    fetchImpl: routeFetch({ "/repos/actions/checkout": { body: { id: 197814629, owner: { id: 44036562 } } } }, calls),
  };
  assert.deepEqual(await new FetchGitHubClient(opts).repoIdentity("actions", "checkout"), {
    ownerId: 44036562,
    repoId: 197814629,
  });
  assert.equal(calls[0]!.url, "https://api.github.com/repos/actions/checkout");
  assertHeaders(calls[0], opts);

  const zero = new FetchGitHubClient({ fetchImpl: routeFetch({ "/repos/o/r": { body: { id: 0, owner: { id: 0 } } } }) });
  await assert.rejects(zero.repoIdentity("o", "r"), (e: unknown) => e instanceof GitHubClientError && e.code === "invalid-response");
});

test("HTTP errors are typed with status; network failures are typed as network", async () => {
  for (const status of [500, 403]) {
    const c = new FetchGitHubClient({ fetchImpl: routeFetch({ "/repos/o/r": { status } }) });
    await assert.rejects(
      c.repoIdentity("o", "r"),
      (e: unknown) => e instanceof GitHubClientError && e.code === "http" && e.status === status,
    );
  }
  const dead = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  await assert.rejects(
    new FetchGitHubClient({ fetchImpl: dead }).repoIdentity("o", "r"),
    (e: unknown) => e instanceof GitHubClientError && e.code === "network",
  );
});

test("baseUrl defaults to api.github.com and strips trailing slashes; GHE api roots work", async () => {
  const calls: Call[] = [];
  const c = new FetchGitHubClient({
    baseUrl: "https://ghe.example.com/api/v3///",
    fetchImpl: routeFetch({ "/repos/o/r": { body: { id: 1, owner: { id: 2 } } } }, calls),
  });
  assert.deepEqual(await c.repoIdentity("o", "r"), { ownerId: 2, repoId: 1 });
  assert.equal(calls[0]!.url, "https://ghe.example.com/api/v3/repos/o/r");

  const callsDefault: Call[] = [];
  const d = new FetchGitHubClient({ fetchImpl: routeFetch({ "/commits/": { body: { sha: A_SHA } } }, callsDefault) });
  await d.resolveRef("o", "r", A_SHA);
  assert.ok(callsDefault[0]!.url.startsWith(`${DEFAULT_GITHUB_API_BASE_URL}/repos/o/r/commits/`));
});

test("FetchGitHubClient satisfies the GitHubClient interface", () => {
  const c: GitHubClient = new FetchGitHubClient({ token: undefined });
  void c;
});
