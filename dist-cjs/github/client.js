"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.FetchGitHubClient = exports.DEFAULT_GITHUB_API_BASE_URL = exports.GitHubClientError = void 0;
const action_meta_ts_1 = require("../action-meta.js");
const pin_ts_1 = require("../pin.js");
const semver_ts_1 = require("../semver.js");
/** A typed failure of the GitHub transport; never used for not-found. */
class GitHubClientError extends Error {
    code;
    /** HTTP status for code "http"; always undefined otherwise. */
    status;
    url;
    constructor(code, msg, opts) {
        super(msg, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
        this.code = code;
        this.status = opts?.status;
        this.url = opts?.url;
        this.name = "GitHubClientError";
    }
}
exports.GitHubClientError = GitHubClientError;
// ── ref-name acceptance (internal/ghapi/refname.go) ───────────────────────────
const describeSuffix = /-g[0-9a-fA-F]{4,}$/;
/**
 * ValidRefName (refname.go): a short tag or branch name that
 * `git check-ref-format --allow-onelevel` accepts, minus a leading "-".
 * A name that fails may be a revision expression (main~1, v1^, @{1}).
 */
function validRefName(name) {
    if (name === "")
        return false;
    if (name === "@" || name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) {
        return false;
    }
    if (name.includes("..") || name.includes("@{") || name.includes("//"))
        return false;
    for (let i = 0; i < name.length; i++) {
        const c = name.charCodeAt(i);
        if (c < 0x20 || c === 0x7f)
            return false;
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
        if (comp.startsWith(".") || comp.endsWith(".lock"))
            return false;
    }
    return true;
}
/**
 * True for a `git describe`-shaped name ("-g<hex>" ending), which the
 * Actions backend refuses as a tag or branch name (refname.go DescribeName).
 */
function isDescribeName(name) {
    return validRefName(name) && describeSuffix.test(name);
}
/** The two qualified names a ref is looked up as, in order (refs.go refNames). */
function refNames(name) {
    if (!validRefName(name) || isDescribeName(name))
        return undefined;
    return ["tag", "branch"];
}
// ── transport helpers ────────────────────────────────────────────────────────
/** Percent-escape a single path segment (Go url.PathEscape ≈ encodeURIComponent). */
function esc(s) {
    return encodeURIComponent(s);
}
/**
 * escapeBranchPath (repos.go): percent-escape each slash-delimited segment
 * of a qualified ref head while preserving the slashes, so branch names
 * like "releases/v4" form a valid git/ref path.
 */
function escapeBranchPath(name) {
    return name.split("/").map(esc).join("/");
}
// ── reverse-lookup name acceptance (internal/ghapi/refname.go) ──────────────────
/** AcceptedRefName (refname.go): a valid ref name the Actions backend accepts (not `git describe` output). */
function acceptedRefName(name) {
    return validRefName(name) && !isDescribeName(name);
}
/**
 * RecordableRefName (refname.go): non-empty, not refs/-qualified, not
 * full-SHA-shaped, and a name the backend accepts. Every reverse-lookup
 * candidate goes through it.
 */
function recordableRefName(name) {
    return name !== "" && !name.startsWith("refs/") && !(0, pin_ts_1.isFullSha)(name) && acceptedRefName(name);
}
/**
 * pick.go pickPreferredTag with an empty hint: full semver (v1.2.3, no
 * splat) first, then any semver, then pickPreferred's lexicographic
 * first. Family gate: tag.go Family = prefix minus a trailing "v", so the
 * hint-less family "" admits both bare and v-prefixed tags (pick.go
 * "actions/verify/v0.5.1 never outranks v1"); path-prefixed candidates
 * fall past our semver regex to the lexicographic fallback.
 */
function pickPreferredTag(candidates) {
    if (candidates.length === 0)
        return undefined;
    let bestFull;
    let bestFullVer;
    let bestAny;
    let bestAnyVer;
    for (const c of candidates) {
        const sv = (0, semver_ts_1.parseSemVer)(c);
        if (sv === undefined || (sv.prefix !== "" && sv.prefix !== "v"))
            continue;
        if ((0, semver_ts_1.isFull)(sv) && (bestFullVer === undefined || (0, semver_ts_1.semverGreater)(sv, bestFullVer))) {
            bestFull = c;
            bestFullVer = sv;
        }
        if (bestAnyVer === undefined || (0, semver_ts_1.semverGreater)(sv, bestAnyVer)) {
            bestAny = c;
            bestAnyVer = sv;
        }
    }
    if (bestFull !== undefined)
        return bestFull;
    if (bestAny !== undefined)
        return bestAny;
    let best = candidates[0];
    for (const c of candidates)
        if (c < best)
            best = c;
    return best;
}
// ── client ───────────────────────────────────────────────────────────────────
/** Default token-less GitHub.com REST root. */
exports.DEFAULT_GITHUB_API_BASE_URL = "https://api.github.com";
/** FetchGitHubClient: LockfileResolver over the GitHub REST API (v3) with the global fetch. */
class FetchGitHubClient {
    baseUrl;
    token;
    fetchImpl;
    constructor(opts = {}) {
        // erasable-syntax rule: no parameter properties, so assign here.
        this.baseUrl = (opts.baseUrl ?? exports.DEFAULT_GITHUB_API_BASE_URL).replace(/\/+$/, "");
        this.token = opts.token;
        this.fetchImpl = opts.fetchImpl ?? fetch;
    }
    /** resolveRef — see GitHubClient. Ports ghapi LookupRefName/restCommit. */
    async resolveRef(owner, repo, ref) {
        if ((0, pin_ts_1.isFullSha)(ref)) {
            // Full SHAs resolve directly through the commits API (restCommit).
            const commit = await this.commitSha(owner, repo, ref);
            return commit === undefined ? undefined : { commit, kind: "sha" };
        }
        // A name the backend refuses is never looked up (refName→ nil).
        const kinds = refNames(ref);
        if (kinds === undefined)
            return undefined;
        for (const kind of kinds) {
            const qualified = kind === "tag" ? `refs/tags/${ref}` : `refs/heads/${ref}`;
            const target = await this.exactRef(owner, repo, qualified);
            if (target.found)
                return { commit: target.commit, kind };
        }
        return undefined;
    }
    /** repoIdentity — see GitHubClient. Ports ghapi repoMetadata/RepoIDs. */
    async repoIdentity(owner, repo) {
        const body = await this.restJson(`repos/${esc(owner)}/${esc(repo)}`);
        if (body === undefined)
            return undefined;
        const ownerId = body.owner?.id;
        const repoId = body.id;
        if (typeof ownerId !== "number" || typeof repoId !== "number" || ownerId === 0 || repoId === 0) {
            throw new GitHubClientError("invalid-response", `repos/${owner}/${repo} returned zero or non-numeric IDs (owner=${String(ownerId)} repo=${String(repoId)})`);
        }
        return { ownerId, repoId };
    }
    /**
     * fetchActionYml — see LockfileResolver. Ports the GraphQL file/fileYaml
     * pair (graphql_action_files.go) and rest_fallback.go anonGetFileContent:
     * raw media type on GET /repos/{owner}/{repo}/contents/action.yml, with a
     * miss on the .yml spelling falling through to .yaml; a miss on both is
     * undefined (definitively not found), never an error. Bodies over
     * MAX_ACTION_META_SIZE (MaxActionMetaSize) are invalid responses.
     */
    async fetchActionYml(owner, repo, ref) {
        return this.contentFileRaw(owner, repo, "action.yml", ref);
    }
    /**
     * fetchActionYmlAt — see LockfileResolver. The sub-action manifest at
     * {path}/action.yml (the GraphQL query's ymlPath for ref.Path != ""),
     * with the same .yml → .yaml fallthrough.
     */
    async fetchActionYmlAt(owner, repo, path, ref) {
        return this.contentFileRaw(owner, repo, `${path}/action.yml`, ref);
    }
    /**
     * findTagForCommit — see LockfileResolver. Ports reverse_lookup.go
     * refCandidates.tagsAt (first page, recordable names, equal-fold SHA)
     * and pick.go pickPreferredTag. Divergence, documented per method: only
     * the tags REST first page is read (up to 100 tags).
     */
    async findTagForCommit(owner, repo, sha) {
        const tags = await this.restJson(`repos/${esc(owner)}/${esc(repo)}/tags?per_page=100`);
        if (tags === undefined || !Array.isArray(tags))
            return undefined;
        const names = [];
        for (const t of tags) {
            if (t === undefined || typeof t.name !== "string")
                continue;
            const tsha = t.commit?.sha;
            if (typeof tsha !== "string" || tsha.toLowerCase() !== sha.toLowerCase())
                continue;
            if (!recordableRefName(t.name))
                continue;
            names.push(t.name);
        }
        return pickPreferredTag(names);
    }
    /**
     * findBranchForCommit — see LockfileResolver. Ports reverse_lookup.go
     * searchContainingBranch's exact-HEAD fast path and pick.go pickPreferred
     * without hints (lexicographic first). Divergences, documented per method:
     * only branches whose HEAD IS the commit count (no Compare API ancestry
     * walk), first REST page only, and no hint/default/protected-tier ordering.
     */
    async findBranchForCommit(owner, repo, sha) {
        const branches = await this.restJson(`repos/${esc(owner)}/${esc(repo)}/branches?per_page=100`);
        if (branches === undefined || !Array.isArray(branches))
            return undefined;
        let best;
        for (const b of branches) {
            if (b === undefined || typeof b.name !== "string")
                continue;
            if (!recordableRefName(b.name))
                continue;
            const head = b.commit?.sha;
            if (typeof head !== "string" || head.toLowerCase() !== sha.toLowerCase())
                continue;
            if (best === undefined || b.name < best)
                best = b.name;
        }
        return best;
    }
    // ── internals ───────────────────────────────────────────────────────────────
    /**
     * exactRef (refs.go): does the exact qualified ref exist, and what commit
     * does it peel to? An annotated tag peels through the commits API; a ref
     * that exists but targets a non-commit keeps commit "".
     */
    async exactRef(owner, repo, qualified) {
        // git/ref/{qualified minus the refs/ prefix}; the response's own `ref`
        // must match, else the endpoint answered a prefix-relative listing.
        const path = `repos/${esc(owner)}/${esc(repo)}/git/ref/${escapeBranchPath(qualified.slice("refs/".length))}`;
        const body = await this.restJson(path);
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
    async commitSha(owner, repo, ref) {
        const body = await this.restJson(`repos/${esc(owner)}/${esc(repo)}/commits/${esc(ref)}`);
        if (body === undefined)
            return undefined;
        if (typeof body.sha !== "string" || body.sha === "") {
            throw new GitHubClientError("invalid-response", `commits response for ${owner}/${repo}@${ref} carries no sha`);
        }
        return body.sha;
    }
    /**
     * restGet (refs.go): GET a REST path and decode its JSON body.
     * Undefined — never an error — on 404/422.
     */
    async restJson(path) {
        const url = `${this.baseUrl}/${path}`;
        let response;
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
        }
        catch (cause) {
            throw new GitHubClientError("network", `request to ${url} failed: ${String(cause?.message ?? cause)}`, { url, cause });
        }
        if (response.status === 404 || response.status === 422)
            return undefined;
        if (!response.ok) {
            throw new GitHubClientError("http", `GitHub API returned HTTP ${response.status} for ${url}`, { status: response.status, url });
        }
        try {
            return (await response.json());
        }
        catch (cause) {
            throw new GitHubClientError("invalid-response", `could not decode JSON from ${url}: ${String(cause?.message ?? cause)}`, { url, cause });
        }
    }
    /**
     * contentFileRaw: fetch a file path from the contents endpoint as raw
     * text (rest_fallback.go anonGetFileContent: `escapeContentPath`, ref
     * query-escaped, raw media type), enforcing MaxActionMetaSize on the
     * BODY length (byte length, not chars). 404/422 → undefined.
     * The .yml spelling falling through to .yaml happens in the caller
     * (GraphQL's file + fileYaml pair).
     */
    async contentFileRaw(owner, repo, filePath, ref) {
        const yml = await this.rawContent(owner, repo, filePath, ref);
        if (yml !== undefined)
            return yml;
        const slash = filePath.lastIndexOf("/");
        const yamlPath = `${filePath.slice(0, slash + 1)}action.yaml`;
        return this.rawContent(owner, repo, yamlPath, ref);
    }
    /** One raw-media contents GET; every error class mirrors restJson. */
    async rawContent(owner, repo, filePath, ref) {
        const path = filePath.split("/").map(esc).join("/");
        const url = `${this.baseUrl}/repos/${esc(owner)}/${esc(repo)}/contents/${path}?ref=${encodeURIComponent(ref)}`;
        let response;
        try {
            response = await this.fetchImpl(url, {
                method: "GET",
                headers: {
                    Accept: "application/vnd.github.raw+json",
                    "X-GitHub-Api-Version": "2022-11-28",
                    ...(this.token === undefined ? {} : { Authorization: `Bearer ${this.token}` }),
                },
                redirect: "follow",
            });
        }
        catch (cause) {
            throw new GitHubClientError("network", `request to ${url} failed: ${String(cause?.message ?? cause)}`, { url, cause });
        }
        if (response.status === 404 || response.status === 422)
            return undefined;
        if (!response.ok) {
            throw new GitHubClientError("http", `GitHub API returned HTTP ${response.status} for ${url}`, { status: response.status, url });
        }
        let bytes;
        try {
            bytes = await response.arrayBuffer();
        }
        catch (cause) {
            throw new GitHubClientError("invalid-response", `could not read body from ${url}: ${String(cause?.message ?? cause)}`, { url, cause });
        }
        if (bytes.byteLength > action_meta_ts_1.MAX_ACTION_META_SIZE) {
            throw new GitHubClientError("invalid-response", `action.yml for ${owner}/${repo}@${ref} is ${bytes.byteLength} bytes (max ${action_meta_ts_1.MAX_ACTION_META_SIZE})`, { url });
        }
        return new TextDecoder().decode(bytes);
    }
}
exports.FetchGitHubClient = FetchGitHubClient;
//# sourceMappingURL=client.js.map