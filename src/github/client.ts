/**
 * GitHub REST transport behind the injected GitHubClient interface,
 * ported from `github/gh-actions-lock` internal/ghapi/{refs,repos}.go
 * (MIT). Node's built-in fetch only; no other dependencies.
 *
 * Endpoint shapes, ported from refs.go:
 *   - GET /repos/{owner}/{repo}/git/ref/{qualified-without-"refs/"-prefix}
 *     for the exact-name tag/branch lookup — slashes inside a branch name
 *     are preserved as separators while each segment is percent-escaped
 *     (escapeBranchPath), and the response's `ref` must equal the
 *     qualified name or the lookup misses (Go fetchGitRef).
 *   - GET /repos/{owner}/{repo}/commits/{ref} for peeling annotated tags
 *     and for resolving full SHAs.
 *   - GET /repos/{owner}/{repo} for identity (repos.go repoMetadata):
 *     the repo `id` doubles as the lockfile's repo_id; the owner `id` is
 *     the owner_id.
 * Rest lookup order is tags, then branches, an existing tag always wins
 * even when it doesn't peel to a commit (LookupRefName); 404/422 mean
 * not-found rather than error (restGet).
 */

import { isFullSha } from "../pin.ts";

/** What a ref resolution found. `kind: "sha"` marks a direct commit SHA. */
export interface ResolvedRef {
  /** The commit the ref names; "" when the ref exists but peels to no commit (a tree/blob). */
  readonly commit: string;
  readonly kind: "tag" | "branch" | "sha";
}

/** Numeric identity of a repository: the lockfile's owner_id/repo_id pair. */
export interface RepoIdentity {
  readonly ownerId: number;
  readonly repoId: number;
}

/**
 * The GitHub API transport this library needs. All network access in the
 * library flows through it; `undefined` always means definitively
 * not-found (404/422), never a network or auth failure — those reject.
 */
export interface GitHubClient {
  /**
   * Look a ref up the way the Actions backend does: namespaced
   * refs/tags/{ref} then refs/heads/{ref} by exact name (tag wins); a
   * full SHA via the commits API. Returns undefined when neither exists —
   * the ref (or repo) is definitively not there.
   */
  resolveRef(owner: string, repo: string, ref: string): Promise<ResolvedRef | undefined>;
  /** /repos/{owner}/{repo} identity; undefined when the repo is gone/invisible. */
  repoIdentity(owner: string, repo: string): Promise<RepoIdentity | undefined>;
}

/** Machine-readable failure classes for GitHubClientError. */
export type GitHubClientErrorCode =
  /** A non-404/422 HTTP response. `status` carries the code. */
  | "http"
  /** The transport itself failed (connection refused, DNS, TLS, ...). */
  | "network"
  /** A 2xx response whose body isn't usable JSON. */
  | "invalid-response";

/** A typed failure of the GitHub transport; never used for not-found. */
export class GitHubClientError extends Error {
  readonly code: GitHubClientErrorCode;
  /** HTTP status for code "http"; always undefined otherwise. */
  readonly status: number | undefined;
  readonly url: string | undefined;

  constructor(code: GitHubClientErrorCode, msg: string, opts?: { status?: number; url?: string; cause?: unknown }) {
    super(msg, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.code = code;
    this.status = opts?.status;
    this.url = opts?.url;
    this.name = "GitHubClientError";
  }
}

/** Options for FetchGitHubClient. All optional. */
export interface FetchGitHubClientOptions {
  /** API base; defaults to "https://api.github.com". Turn GHES/GHE.com roots into "https://HOST/api/v3". */
  readonly baseUrl?: string;
  /** PAT or token; omitted for unauthenticated public-API use (rate limits apply). */
  readonly token?: string;
  /** fetch implementation; defaults to the global fetch. Tests inject a fake here. */
  readonly fetchImpl?: typeof fetch;
}

// ── ref-name acceptance (internal/ghapi/refname.go) ───────────────────────────

const describeSuffix = /-g[0-9a-fA-F]{4,}$/;

/**
 * ValidRefName (refname.go): a short tag or branch name that
 * `git check-ref-format --allow-onelevel` accepts, minus a leading "-".
 * A name that fails may be a revision expression (main~1, v1^, @{1}).
 */
function validRefName(name: string): boolean {
  if (name === "") return false;
  if (name === "@" || name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) {
    return false;
  }
  if (name.includes("..") || name.includes("@{") || name.includes("//")) return false;
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return false;
    switch (c) {
      case 0x20: // space
      case 0x7e: // ~
      case 0x5e: // ^
      case 0x3a: // :
      case 0x3f: // ?
      case 0x2a: // *
      case 0x5b: // [
      case 0x5c: // backslash
        return false;
      default:
        break;
    }
  }
  for (const comp of name.split("/")) {
    if (comp.startsWith(".") || comp.endsWith(".lock")) return false;
  }
  return true;
}

/**
 * True for a `git describe`-shaped name ("-g<hex>" ending), which the
 * Actions backend refuses as a tag or branch name (refname.go DescribeName).
 */
function isDescribeName(name: string): boolean {
  return validRefName(name) && describeSuffix.test(name);
}

/** The two qualified names a ref is looked up as, in order (refs.go refNames). */
function refNames(name: string): ("tag" | "branch")[] | undefined {
  if (!validRefName(name) || isDescribeName(name)) return undefined;
  return ["tag", "branch"];
}

// ── transport helpers ────────────────────────────────────────────────────────

/** Percent-escape a single path segment (Go url.PathEscape ≈ encodeURIComponent). */
function esc(s: string): string {
  return encodeURIComponent(s);
}

/**
 * escapeBranchPath (repos.go): percent-escape each slash-delimited segment
 * of a qualified ref head while preserving the slashes, so branch names
 * like "releases/v4" form a valid git/ref path.
 */
function escapeBranchPath(name: string): string {
  return name.split("/").map(esc).join("/");
}

/** Shape of git/ref responses (refs.go gitRefBody). */
interface GitRefBody {
  ref?: string;
  object?: { sha?: string; type?: string };
}

/** Shape of commits/{ref} and repos/{owner}/{repo} responses. */
interface CommitBody {
  sha?: string;
}

interface RepoBody {
  id?: number;
  owner?: { id?: number };
}

// ── client ───────────────────────────────────────────────────────────────────

/** Default token-less GitHub.com REST root. */
export const DEFAULT_GITHUB_API_BASE_URL = "https://api.github.com";

/** FetchGitHubClient: GitHubClient over the GitHub REST API (v3) with the global fetch. */
export class FetchGitHubClient implements GitHubClient {
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: FetchGitHubClientOptions = {}) {
    // erasable-syntax rule: no parameter properties, so assign here.
    this.baseUrl = (opts.baseUrl ?? DEFAULT_GITHUB_API_BASE_URL).replace(/\/+$/, "");
    this.token = opts.token;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  /** resolveRef — see GitHubClient. Ports ghapi LookupRefName/restCommit. */
  async resolveRef(owner: string, repo: string, ref: string): Promise<ResolvedRef | undefined> {
    if (isFullSha(ref)) {
      // Full SHAs resolve directly through the commits API (restCommit).
      const commit = await this.commitSha(owner, repo, ref);
      return commit === undefined ? undefined : { commit, kind: "sha" };
    }
    // A name the backend refuses is never looked up (refName→ nil).
    const kinds = refNames(ref);
    if (kinds === undefined) return undefined;
    for (const kind of kinds) {
      const qualified = kind === "tag" ? `refs/tags/${ref}` : `refs/heads/${ref}`;
      const target = await this.exactRef(owner, repo, qualified);
      if (target.found) return { commit: target.commit, kind };
    }
    return undefined;
  }

  /** repoIdentity — see GitHubClient. Ports ghapi repoMetadata/RepoIDs. */
  async repoIdentity(owner: string, repo: string): Promise<RepoIdentity | undefined> {
    const body = await this.restJson<RepoBody>(`repos/${esc(owner)}/${esc(repo)}`);
    if (body === undefined) return undefined;
    const ownerId = body.owner?.id;
    const repoId = body.id;
    if (typeof ownerId !== "number" || typeof repoId !== "number" || ownerId === 0 || repoId === 0) {
      throw new GitHubClientError("invalid-response", `repos/${owner}/${repo} returned zero or non-numeric IDs (owner=${String(ownerId)} repo=${String(repoId)})`);
    }
    return { ownerId, repoId };
  }

  // ── internals ───────────────────────────────────────────────────────────────

  /**
   * exactRef (refs.go): does the exact qualified ref exist, and what commit
   * does it peel to? An annotated tag peels through the commits API; a ref
   * that exists but targets a non-commit keeps commit "".
   */
  private async exactRef(
    owner: string,
    repo: string,
    qualified: string,
  ): Promise<{ found: boolean; commit: string }> {
    // git/ref/{qualified minus the refs/ prefix}; the response's own `ref`
    // must match, else the endpoint answered a prefix-relative listing.
    const path = `repos/${esc(owner)}/${esc(repo)}/git/ref/${escapeBranchPath(qualified.slice("refs/".length))}`;
    const body = await this.restJson<GitRefBody>(path);
    if (body === undefined || body.ref !== qualified || body.object === undefined || body.object.sha === undefined || body.object.sha === "") {
      return { found: false, commit: "" };
    }
    if (body.object.type !== "tag") {
      // A lightweight tag / branch points straight at the commit; other
      // object types (tree, blob) exist but peel nowhere.
      return { found: true, commit: body.object.type === "commit" ? body.object.sha : "" };
    }
    // Annotated tag object: peel through the commits API (restCommit).
    const sha = await this.commitSha(owner, repo, qualified);
    return { found: true, commit: sha === undefined ? "" : sha };
  }

  /** restCommit (refs.go): the commit SHA a ref peels to; undefined on 404/422. */
  private async commitSha(owner: string, repo: string, ref: string): Promise<string | undefined> {
    const body = await this.restJson<CommitBody>(`repos/${esc(owner)}/${esc(repo)}/commits/${esc(ref)}`);
    if (body === undefined) return undefined;
    if (typeof body.sha !== "string" || body.sha === "") {
      throw new GitHubClientError("invalid-response", `commits response for ${owner}/${repo}@${ref} carries no sha`);
    }
    return body.sha;
  }

  /**
   * restGet (refs.go): GET a REST path and decode its JSON body.
   * Undefined — never an error — on 404/422.
   */
  private async restJson<T>(path: string): Promise<T | undefined> {
    const url = `${this.baseUrl}/${path}`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "GET",
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          ...(this.token === undefined ? {} : { Authorization: `Bearer ${this.token}` }),
        },
        redirect: "follow",
      });
    } catch (cause) {
      throw new GitHubClientError("network", `request to ${url} failed: ${String((cause as Error)?.message ?? cause)}`, { url, cause });
    }
    if (response.status === 404 || response.status === 422) return undefined;
    if (!response.ok) {
      throw new GitHubClientError("http", `GitHub API returned HTTP ${response.status} for ${url}`, { status: response.status, url });
    }
    try {
      return (await response.json()) as T;
    } catch (cause) {
      throw new GitHubClientError("invalid-response", `could not decode JSON from ${url}: ${String((cause as Error)?.message ?? cause)}`, { url, cause });
    }
  }
}
