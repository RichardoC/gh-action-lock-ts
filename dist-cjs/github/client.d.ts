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
import type { LockfileResolver } from "./resolve.ts";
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
"http"
/** The transport itself failed (connection refused, DNS, TLS, ...). */
 | "network"
/** A 2xx response whose body isn't usable JSON. */
 | "invalid-response";
/** A typed failure of the GitHub transport; never used for not-found. */
export declare class GitHubClientError extends Error {
    readonly code: GitHubClientErrorCode;
    /** HTTP status for code "http"; always undefined otherwise. */
    readonly status: number | undefined;
    readonly url: string | undefined;
    constructor(code: GitHubClientErrorCode, msg: string, opts?: {
        status?: number;
        url?: string;
        cause?: unknown;
    });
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
/** Default token-less GitHub.com REST root. */
export declare const DEFAULT_GITHUB_API_BASE_URL = "https://api.github.com";
/** FetchGitHubClient: LockfileResolver over the GitHub REST API (v3) with the global fetch. */
export declare class FetchGitHubClient implements GitHubClient, LockfileResolver {
    private readonly baseUrl;
    private readonly token;
    private readonly fetchImpl;
    constructor(opts?: FetchGitHubClientOptions);
    /** resolveRef — see GitHubClient. Ports ghapi LookupRefName/restCommit. */
    resolveRef(owner: string, repo: string, ref: string): Promise<ResolvedRef | undefined>;
    /** repoIdentity — see GitHubClient. Ports ghapi repoMetadata/RepoIDs. */
    repoIdentity(owner: string, repo: string): Promise<RepoIdentity | undefined>;
    /**
     * fetchActionYml — see LockfileResolver. Ports the GraphQL file/fileYaml
     * pair (graphql_action_files.go) and rest_fallback.go anonGetFileContent:
     * raw media type on GET /repos/{owner}/{repo}/contents/action.yml, with a
     * miss on the .yml spelling falling through to .yaml; a miss on both is
     * undefined (definitively not found), never an error. Bodies over
     * MAX_ACTION_META_SIZE (MaxActionMetaSize) are invalid responses.
     */
    fetchActionYml(owner: string, repo: string, ref: string): Promise<string | undefined>;
    /**
     * fetchActionYmlAt — see LockfileResolver. The sub-action manifest at
     * {path}/action.yml (the GraphQL query's ymlPath for ref.Path != ""),
     * with the same .yml → .yaml fallthrough.
     */
    fetchActionYmlAt(owner: string, repo: string, path: string, ref: string): Promise<string | undefined>;
    /**
     * findTagForCommit — see LockfileResolver. Ports reverse_lookup.go
     * refCandidates.tagsAt (first page, recordable names, equal-fold SHA)
     * and pick.go pickPreferredTag. Divergence, documented per method: only
     * the tags REST first page is read (up to 100 tags).
     */
    findTagForCommit(owner: string, repo: string, sha: string): Promise<string | undefined>;
    /**
     * findBranchForCommit — see LockfileResolver. Ports reverse_lookup.go
     * searchContainingBranch's exact-HEAD fast path and pick.go pickPreferred
     * without hints (lexicographic first). Divergences, documented per method:
     * only branches whose HEAD IS the commit count (no Compare API ancestry
     * walk), first REST page only, and no hint/default/protected-tier ordering.
     */
    findBranchForCommit(owner: string, repo: string, sha: string): Promise<string | undefined>;
    /**
     * exactRef (refs.go): does the exact qualified ref exist, and what commit
     * does it peel to? An annotated tag peels through the commits API; a ref
     * that exists but targets a non-commit keeps commit "".
     */
    private exactRef;
    /** restCommit (refs.go): the commit SHA a ref peels to; undefined on 404/422. */
    private commitSha;
    /**
     * restGet (refs.go): GET a REST path and decode its JSON body.
     * Undefined — never an error — on 404/422.
     */
    private restJson;
    /**
     * contentFileRaw: fetch a file path from the contents endpoint as raw
     * text (rest_fallback.go anonGetFileContent: `escapeContentPath`, ref
     * query-escaped, raw media type), enforcing MaxActionMetaSize on the
     * BODY length (byte length, not chars). 404/422 → undefined.
     * The .yml spelling falling through to .yaml happens in the caller
     * (GraphQL's file + fileYaml pair).
     */
    private contentFileRaw;
    /** One raw-media contents GET; every error class mirrors restJson. */
    private rawContent;
}
