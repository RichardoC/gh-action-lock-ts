"use strict";
/**
 * The M2 lockfile generator: resolve every `uses:` in the given workflows
 * into a lockfile matching `gh actions-lock`'s dependency DAG
 * (direct pins per workflow, transitive closure in per-entry `uses:` lists).
 *
 * Ported from `github/gh-actions-lock` (MIT), primarily:
 *   - internal/resolve/discovery.go — ResolveAllRecursive: the BFS waves,
 *     the path-aware `seen{}` dedup (ghapi.ForActionRef: owner/repo
 *     lowercased, sub-action path and ref preserved; full SHAs lowered on
 *     intake, as internal/pipeline/parse.go lowercaseSHAs does), the depth
 *     cap, CompositeUses, and the missing-action.yml-is-a-leaf rule
 *     (`if yml == "" { continue }`).
 *   - internal/uses/uses.go — Classify: which `uses:` values lock (remote
 *     repository actions); which never reach a lockfile (`./…` local
 *     paths, `docker://` images, `${{ }}` expressions, bare `$/…`
 *     self-repository refs — inherently pinned against the running SHA);
 *     and which are backend errors that are never skipped (malformed refs,
 *     `$/…@ref` self-repository values, multiple `@`, a reusable workflow
 *     referenced inside a step). Reusable workflows at the job level are
 *     NOT locked by upstream (workflowfile.go stepUsesNodes: "Job-level
 *     `uses:` calls a reusable workflow, which the lockfile doesn't lock
 *     (#179)") — this library diverges deliberately (supervisor decision)
 *     and pins them at OWNER/REPO@REF (workflow-file path dropped), because
 *     the committed verifyLocalCoverage contract requires such a use to be
 *     covered by an owner/repo@ref entry, and #179 is a writer-scope
 *     limitation, not a format constraint.
 *   - internal/lockfile/state.go Set — writer semantics: entry.ref is the
 *     pin-key ref for symbolic pins; a bare-SHA entry records the
 *     discovered tag, then branch, in its ref field (reverse_lookup.go
 *     ReverseLookup / DiscoverContaining) while the KEY keeps the SHA;
 *     per-entry `uses:` lists are the parent→children edges (self-edges
 *     dropped, sorted, deduped); each workflow's list holds ONLY the refs
 *     that appear in the workflow file itself. Maintainer note: the upstream
 *     READER doc comment (actions-lockfile File.Workflows) loosely says
 *     "flat, transitive list" — that disagrees with the writer and the
 *     upstream repository's own committed lockfile; trust the writer and
 *     fixtures, don't "fix" the writer to match the comment.
 *   - internal/resolve/resolver.go — DefaultMaxRecursionDepth = 10, "the
 *     runner's composite action recursion limit".
 *
 * Divergences from the Go CLI, all deliberate and required by this
 * library's shape (YAML-agnostic: the caller supplies raw `uses:` strings,
 * never workflow files):
 *   - In-workflow expression `uses:` are skipped; Go's workflowfile.Parse
 *     aborts the whole workflow, but nothing can pin an expression.
 *   - The CLI narrows imprecise direct refs (v4 → v4.3.1) and rewrites
 *     workflow files on disk; this generator keys every pin by the ref as
 *     written, which is exactly what the Actions backend looks the pin up
 *     by at run time.
 *   - Malformed/oversized fetched action.yml: Go's CompositeUses swallows
 *     the parse error and treats the action as a leaf; here the entry is
 *     still written (Go keeps the dep) but an `invalid-action-yml` WARNING
 *     reports the leaf-ed DAG so the truncation is never silent.
 *   - Cycles: the Go pipeline relies on the reader's LOCKFILE_USES_CYCLE
 *     rejection when the file is read back; resolveLockfile detects the
 *     cycle, emits a `cycle` ERROR finding, and drops the closing
 *     back-edge so the emitted text still parses through this library's
 *     own parse().
 *   - The depth cap: Go aborts the run with "composite action recursion
 *     exceeded max depth N" keeping partial results. resolveLockfile defaults
 *     to an EXPLICIT typed failure now: it throws MaxDepthExceededError
 *     (the cap + the unexpanded frontier pins) rather than paging through
 *     soft warnings. Callers who want Go's keep-partial-results leniency
 *     pass onMaxDepthExceeded: "finding" — then the trip surfaces twice
 *     (one `max-depth-exceeded` WARNING finding per unexpanded frontier pin
 *     for machine consumers, plus a single process.emitWarning call, code
 *     GH_ACTION_LOCK_MAX_DEPTH_EXCEEDED, type "GHActionLock" — the canonical
 *     non-fatal Node notification channel, guarded so the pure core stays
 *     loadable outside Node. No console.*, no throw in that mode).
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.MAX_DEPTH_EXCEEDED_WARNING_TYPE = exports.MAX_DEPTH_EXCEEDED_WARNING_CODE = exports.DEFAULT_RESOLVE_CONCURRENCY = exports.DEFAULT_MAX_RECURSION_DEPTH = void 0;
exports.resolveLockfile = resolveLockfile;
const pin_ts_1 = require("../pin.js");
const serialize_ts_1 = require("../serialize.js");
const uses_ts_1 = require("../uses.js");
const action_meta_ts_1 = require("../action-meta.js");
const errors_ts_1 = require("../errors.js");
const client_ts_1 = require("./client.js");
/** gh-actions-lock resolver.go DefaultMaxRecursionDepth (10): the runner's composite recursion limit. */
exports.DEFAULT_MAX_RECURSION_DEPTH = 10;
/** Bounded parallel resolver calls (same default width as verify-pins.ts). */
exports.DEFAULT_RESOLVE_CONCURRENCY = 5;
/** process.emitWarning code used when the composite recursion cap trips. */
exports.MAX_DEPTH_EXCEEDED_WARNING_CODE = "GH_ACTION_LOCK_MAX_DEPTH_EXCEEDED";
/** process.emitWarning type (warning name) used when the cap trips. */
exports.MAX_DEPTH_EXCEEDED_WARNING_TYPE = "GHActionLock";
/** ghapi.ForActionRef keying: lowercased owner/repo, path and ref preserved. */
function visitKey(v) {
    return `${v.owner.toLowerCase()}/${v.repo.toLowerCase()}|${v.path}|${v.ref}`;
}
/** Pin key at runner-download granularity (canonical OWNER/REPO@REF; SHA already lowered). */
function pinKeyOf(v) {
    return (0, pin_ts_1.indexKey)(v.owner, v.repo, v.ref);
}
function compareKeys(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}
/** uses.go Classify problem strings, for the error findings' messages. */
const problemMalformed = "is not an action reference the Actions backend accepts";
const problemExtraAt = "has more than one @; the Actions backend expects {owner}/{repo}[/path]@ref";
const problemStepWF = "is a reusable workflow; reusable workflows should be referenced at the top-level `jobs.<job_id>.uses` key, not within steps";
function countAt(s) {
    let n = 0;
    for (const c of s)
        if (c === "@")
            n++;
    return n;
}
function isNetworkError(e) {
    return e instanceof client_ts_1.GitHubClientError && (e.code === "http" || e.code === "network");
}
/** Bounded worker pool (same idiom as verify-pins.ts). */
async function runPool(items, width, work) {
    let next = 0;
    const workers = [];
    const n = Math.max(1, Math.min(width, items.length));
    for (let w = 0; w < n; w++) {
        workers.push((async () => {
            for (;;) {
                const i = next++;
                if (i >= items.length)
                    return;
                await work(items[i], i);
            }
        })());
    }
    await Promise.all(workers);
}
// ── main entry point ──────────────────────────────────────────────────────────
/**
 * Generate a lockfile from the workflows' raw `uses:` strings: BFS from
 * each workflow's remote uses through composite action manifests, emitting
 * the per-entry DAG exactly as `gh actions-lock` writes it.
 *
 * Deterministic regardless of transport timing: every wave's results are
 * re-ordered to the wave's queue order before children are enqueued, and
 * findings are sorted by (workflowPath, pinKey, kind) at the end.
 */
async function resolveLockfile(workflows, resolver, opts = {}) {
    const maxDepth = Math.max(0, opts.maxDepth ?? exports.DEFAULT_MAX_RECURSION_DEPTH);
    const concurrency = Math.max(1, opts.concurrency ?? exports.DEFAULT_RESOLVE_CONCURRENCY);
    const findings = [];
    const pushFinding = (f) => {
        findings.push(f);
    };
    // Coalesced single-flight caches (ghapi singleflight / State.lookupIDs):
    // at most one in-flight transport call per identity, shared across waves.
    const calls = new Map();
    const coalesce = (key, mk) => {
        let p = calls.get(key);
        if (p === undefined) {
            p = mk();
            calls.set(key, p);
            p.catch(() => undefined);
        }
        return p;
    };
    const identityOf = (owner, repo) => coalesce(`i|${owner.toLowerCase()}/${repo.toLowerCase()}`, () => resolver.repoIdentity(owner, repo));
    const tagOf = (owner, repo, sha) => {
        const fn = resolver.findTagForCommit;
        return fn === undefined
            ? Promise.resolve(undefined)
            : coalesce(`t|${owner.toLowerCase()}/${repo.toLowerCase()}|${sha.toLowerCase()}`, () => fn.call(resolver, owner, repo, sha));
    };
    const branchOf = (owner, repo, sha) => {
        const fn = resolver.findBranchForCommit;
        return fn === undefined
            ? Promise.resolve(undefined)
            : coalesce(`b|${owner.toLowerCase()}/${repo.toLowerCase()}|${sha.toLowerCase()}`, () => fn.call(resolver, owner, repo, sha));
    };
    return resolveLockfileRun(workflows, resolver, {
        maxDepth,
        maxDepthPolicy: opts.onMaxDepthExceeded ?? "error",
        concurrency,
        homeHost: opts.homeHost,
        findings,
        pushFinding,
        identityOf,
        tagOf,
        branchOf,
    });
}
async function resolveLockfileRun(workflows, resolver, ctx) {
    const { maxDepth, maxDepthPolicy, concurrency, pushFinding, identityOf, tagOf, branchOf, findings } = ctx;
    // ── root collection: classify each workflow's raw uses (ExtractActionRefs / Classify) ──
    /** workflow path → direct pin keys (deduped; written sorted). */
    const directLists = new Map();
    for (const wf of workflows) {
        if (!directLists.has(wf.path))
            directLists.set(wf.path, new Set());
    }
    // seen{} is filled at wave assembly, exactly like discovery.go's
    // loop (`if !seen[key] { seen[key] = true; toResolve = append(...) }`);
    // root collection only dedups its own queue here.
    const seen = new Set();
    const queued = new Set();
    let pending = [];
    const queueRoot = (v, workflowPath) => {
        const k = visitKey(v);
        if (queued.has(k))
            return;
        queued.add(k);
        pending.push({ ...v, fetchRef: "", workflowPath });
    };
    for (const wf of workflows) {
        const direct = directLists.get(wf.path);
        for (const raw of wf.uses) {
            // Classify order (uses.go): empty, local, docker, expression,
            // self-repository, multi-@; then parseActionRef / parseReusableWorkflowRef.
            const v = raw.trim();
            if (v === "")
                continue;
            if (v.startsWith("./"))
                continue; // local paths never lock (LocalPaths)
            if (v.startsWith("docker://"))
                continue; // images are out of scope (uses.Image)
            if (v.includes("${"))
                continue; // run-time value; nothing can pin it — see module doc
            if (v.startsWith("$/")) {
                // Bare `$/…` is inherently pinned against the running ref; `@ref` is invalid.
                if (v.includes("@")) {
                    pushFinding({
                        kind: "invalid-self-repository-ref",
                        severity: "error",
                        workflowPath: wf.path,
                        message: `self repository actions must not carry an @ref: ${v}`,
                        remediation: "drop the `@ref` suffix — `$/…` always resolves to the running ref",
                    });
                }
                continue;
            }
            if (countAt(v) > 1) {
                pushFinding({
                    kind: "invalid-uses",
                    severity: "error",
                    workflowPath: wf.path,
                    message: `uses: ${v} ${problemExtraAt}`,
                });
                continue;
            }
            const action = (0, uses_ts_1.parseActionRef)(v);
            if (action !== undefined) {
                const visit = { owner: action.owner, repo: action.repo, path: action.path, ref: (0, serialize_ts_1.canonicalRef)(action.ref) };
                direct.add(pinKeyOf(visit));
                queueRoot(visit, wf.path);
                continue;
            }
            const reusable = (0, uses_ts_1.parseReusableWorkflowRef)(v);
            if (reusable !== undefined) {
                // Supervisor-approved divergence from upstream #179: pin remote
                // reusable workflow calls at OWNER/REPO@REF (workflow-file path
                // dropped), matching the committed verifyLocalCoverage contract.
                const visit = { owner: reusable.owner, repo: reusable.repo, path: "", ref: (0, serialize_ts_1.canonicalRef)(reusable.ref) };
                direct.add(pinKeyOf(visit));
                queueRoot(visit, wf.path);
                continue;
            }
            pushFinding({
                kind: "invalid-uses",
                severity: "error",
                workflowPath: wf.path,
                message: `uses: ${v} ${problemMalformed}`,
            });
        }
    }
    pending.sort((a, b) => compareKeys(visitKey(a), visitKey(b)));
    // ── BFS over composite manifests (ResolveAllRecursive) ──
    const entries = new Map();
    const childEdges = new Map();
    const outcomes = [];
    const resolvePending = async (p) => {
        const pinKey = pinKeyOf(p);
        const nwo = `${p.owner}/${p.repo}`;
        const fail = (f) => {
            pushFinding(f);
            return { pending: p, ok: false, pinKey };
        };
        // Identity first: without owner_id/repo_id the entry cannot be written
        // (State.Set hard-fails lookupIDs; we degrade per-ref instead).
        let identity;
        try {
            identity = await identityOf(p.owner, p.repo);
        }
        catch (cause) {
            return fail(networkFinding(pinKey, p, cause));
        }
        if (identity === undefined) {
            return fail({
                kind: "identity-missing",
                severity: "error",
                pinKey,
                workflowPath: p.workflowPath,
                message: `resolving repo IDs: ${nwo} is missing or not visible to this token`,
                remediation: "if the repository moved or was deleted, update `uses:` and rerun",
            });
        }
        // Ref → commit; a `$/…` sibling visit carries its parent's commit (same tarball).
        let commit;
        if (p.fetchRef !== "") {
            commit = p.fetchRef;
        }
        else {
            let resolved;
            try {
                resolved = await resolver.resolveRef(p.owner, p.repo, p.ref);
            }
            catch (cause) {
                return fail(networkFinding(pinKey, p, cause));
            }
            if (resolved === undefined) {
                // graphql_action_files.go parseActionFileResponse RefNotFoundError wording.
                let message;
                if ((0, pin_ts_1.isFullSha)(p.ref)) {
                    message = `commit ${(0, pin_ts_1.shortSha)(p.ref)} does not exist or is not reachable in ${nwo}`;
                }
                else if (/^[0-9a-fA-F]+$/.test(p.ref)) {
                    message = `version "${p.ref}" does not resolve — if this is a commit, use the full 40-character SHA`;
                }
                else {
                    message = `version "${p.ref}" does not exist`;
                }
                return fail({
                    kind: "ref-unresolvable",
                    severity: "error",
                    pinKey,
                    workflowPath: p.workflowPath,
                    message,
                    remediation: `point \`uses:\` at a tag or branch that exists in ${nwo}, or remove the pin`,
                });
            }
            if (resolved.commit === "") {
                return fail({
                    kind: "ref-unresolvable",
                    severity: "error",
                    pinKey,
                    workflowPath: p.workflowPath,
                    message: `ref ${p.ref} of ${nwo} does not point at a commit; the Actions backend will reject this pin`,
                    remediation: "point `uses:` at a tag or branch that exists, then rerun",
                });
            }
            commit = resolved.commit;
        }
        // Manifest, always at the COMMIT, never a moving ref (discovery.go FetchRef).
        const atCommit = (0, serialize_ts_1.canonicalRef)(commit);
        let manifest;
        try {
            manifest =
                p.path === ""
                    ? await resolver.fetchActionYml(p.owner, p.repo, atCommit)
                    : await (resolver.fetchActionYmlAt !== undefined
                        ? resolver.fetchActionYmlAt(p.owner, p.repo, p.path, atCommit)
                        : resolver.fetchActionYml(p.owner, p.repo, atCommit));
        }
        catch (cause) {
            if (isNetworkError(cause))
                return fail(networkFinding(pinKey, p, cause));
            // e.g. FetchGitHubClient's transport-level 1 MiB guard: definitively
            // unusable, but not a transport failure. CompositeUses swallows this
            // as a leaf; we keep the entry (Go keeps the dep) and warn.
            pushFinding({
                kind: "invalid-action-yml",
                severity: "warning",
                pinKey,
                workflowPath: p.workflowPath,
                message: `action.yml for ${pinKey} is not usable: ${String(cause?.message ?? cause)}`,
                remediation: "the dependency DAG stops at this entry; fix the action's metadata upstream",
            });
            manifest = undefined;
        }
        let manifestUses;
        if (manifest !== undefined) {
            try {
                const meta = (0, action_meta_ts_1.parseActionMeta)(manifest);
                if ("invalid" in meta) {
                    // Go: CompositeUses returns no uses on a parse failure; warn here.
                    pushFinding({
                        kind: "invalid-action-yml",
                        severity: "warning",
                        pinKey,
                        workflowPath: p.workflowPath,
                        message: `action.yml for ${pinKey} is not valid action metadata: ${meta.reason}`,
                        remediation: "the dependency DAG stops at this entry; fix the action's metadata upstream",
                    });
                }
                else if (meta.composite) {
                    manifestUses = meta.uses;
                }
            }
            catch (cause) {
                // LOCKFILE_ACTION_META_TOO_LARGE slipping past a transport guard.
                pushFinding({
                    kind: "invalid-action-yml",
                    severity: "warning",
                    pinKey,
                    workflowPath: p.workflowPath,
                    message: `action.yml for ${pinKey} is not usable: ${String(cause?.message ?? cause)}`,
                    remediation: "the dependency DAG stops at this entry; fix the action's metadata upstream",
                });
            }
        }
        // manifest === undefined: a missing action.yml is a leaf action
        // (discovery.go `if yml == "" { continue }`); no finding.
        // Entry ref (state.go Set): symbolic pins record the ref as written;
        // bare-SHA pins record the discovered tag, then branch (ReverseLookup).
        let entryRef;
        if ((0, pin_ts_1.isFullSha)(p.ref)) {
            const sha = (0, serialize_ts_1.canonicalRef)(p.ref);
            let tag;
            let branch;
            try {
                tag = await tagOf(p.owner, p.repo, sha);
                if (tag === undefined)
                    branch = await branchOf(p.owner, p.repo, sha);
            }
            catch (cause) {
                pushFinding(networkFinding(pinKey, p, cause));
            }
            if (tag === undefined && branch === undefined) {
                // No symbolic ref: the entry keeps the SHA as its ref, an own-SHA
                // entry the Actions backend rejects (OwnSHAEntries / RecordsOwnSHA).
                pushFinding({
                    kind: "no-symbolic-ref",
                    severity: "warning",
                    pinKey,
                    workflowPath: p.workflowPath,
                    message: `lock entry for ${pinKey} records ref ${(0, pin_ts_1.shortSha)(sha)}, a commit SHA rather than the tag or branch it was taken from; the Actions backend rejects this pin`,
                    remediation: "pin `uses:` at the tag or branch this commit came from (find it in the upstream repository), then rerun",
                });
            }
            entryRef = tag ?? branch ?? sha;
        }
        else {
            entryRef = p.ref;
        }
        const algo = commit.length === 64 ? "sha256" : "sha1"; // dep.Dependency.HashAlgoOrDetect
        return {
            pending: p,
            ok: true,
            pinKey,
            commit: atCommit,
            action: {
                ref: entryRef,
                commit: `${algo}-${atCommit}`,
                owner_id: identity.ownerId,
                repo_id: identity.repoId,
            },
            manifestUses,
        };
    };
    let depth = 0;
    while (pending.length > 0) {
        if (depth >= maxDepth) {
            // resolver.go: "composite action recursion exceeded max depth %d".
            // Default policy: an explicit, typed failure — never partial results.
            // "finding": operator steering — never silent — findings + emitWarning.
            const frontierKeys = [...new Set(pending.map((p) => pinKeyOf(p)))].sort(compareKeys);
            if (maxDepthPolicy === "error") {
                throw new errors_ts_1.MaxDepthExceededError(maxDepth, frontierKeys);
            }
            for (const pinKey of frontierKeys) {
                const first = pending.find((p) => pinKeyOf(p) === pinKey);
                pushFinding({
                    kind: "max-depth-exceeded",
                    severity: "warning",
                    pinKey,
                    workflowPath: first.workflowPath,
                    message: `composite action recursion exceeded max depth ${maxDepth} at ${pinKey}; entries beyond the cap are omitted`,
                    remediation: "raise opts.maxDepth if the DAG is legitimately deeper, or audit the pin for cycle-like structure",
                });
            }
            emitMaxDepthWarning(frontierKeys, maxDepth);
            break; // halt the walk with the partial results (Go keeps allDeps)
        }
        // ResolveAllRecursive wave: dedup by path-aware key, resolve in bounded
        // parallel, then re-order to queue order so everything downstream is
        // completion-order independent.
        const wave = [];
        for (const p of pending) {
            if (!seen.has(visitKey(p))) {
                seen.add(visitKey(p));
                wave.push(p);
            }
        }
        if (wave.length === 0)
            break;
        const waveResults = new Array(wave.length);
        await runPool(wave, concurrency, async (item, index) => {
            waveResults[index] = await resolvePending(item);
        });
        const nextPending = [];
        for (const outcome of waveResults) {
            outcomes.push(outcome);
            if (!outcome.action || outcome.manifestUses === undefined)
                continue;
            // CompositeUses: classify each step use; nested remote actions become
            // visits AND parent→child edges.
            for (const rawUse of outcome.manifestUses) {
                const use = rawUse.trim();
                if (use === "")
                    continue;
                if (use.startsWith("./")) {
                    // CompositeLocalPathError: the path names the runner workspace, not the
                    // composite's published tree; never followed or locked upstream.
                    pushFinding({
                        kind: "composite-local",
                        severity: "warning",
                        pinKey: outcome.pinKey,
                        workflowPath: outcome.pending.workflowPath,
                        message: `composite action ${outcome.pinKey} uses local action "${use}", which is not followed`,
                    });
                    continue;
                }
                if (use.startsWith("$/")) {
                    if (use.includes("@")) {
                        // InvalidSelfRepositoryRefError.
                        pushFinding({
                            kind: "invalid-self-repository-ref",
                            severity: "error",
                            pinKey: outcome.pinKey,
                            workflowPath: outcome.pending.workflowPath,
                            message: `composite action ${outcome.pinKey} uses self repository reference "${use}" with a forbidden @ref`,
                            remediation: "drop the `@ref` suffix — `$/…` always resolves to the running ref",
                        });
                        continue;
                    }
                    // Same-tarball sibling: the parent's own repo at its own ref, its
                    // manifest fetched at the parent's commit. No parentMap edge —
                    // parent and child collapse to one lockfile entry (discovery.go).
                    if (outcome.commit === undefined)
                        continue;
                    const sibling = {
                        owner: outcome.pending.owner,
                        repo: outcome.pending.repo,
                        path: use.slice(2),
                        ref: outcome.pending.ref,
                    };
                    nextPending.push({
                        ...sibling,
                        fetchRef: outcome.commit,
                        workflowPath: outcome.pending.workflowPath,
                    });
                    continue;
                }
                if (use.startsWith("docker://"))
                    continue; // uses.Classify Docker
                if (use.includes("${"))
                    continue; // uses.Classify Expression
                if (countAt(use) > 1) {
                    pushFinding({
                        kind: "invalid-uses",
                        severity: "error",
                        pinKey: outcome.pinKey,
                        workflowPath: outcome.pending.workflowPath,
                        message: `composite action ${outcome.pinKey}: uses: ${use} ${problemExtraAt}`,
                    });
                    continue;
                }
                const child = (0, uses_ts_1.parseActionRef)(use);
                if (child !== undefined) {
                    const visit = { owner: child.owner, repo: child.repo, path: child.path, ref: (0, serialize_ts_1.canonicalRef)(child.ref) };
                    const childPinKey = pinKeyOf(visit);
                    // Skip the same-tarball self edge; still visit the sub-action.
                    if (childPinKey !== outcome.pinKey)
                        recordEdge(childEdges, outcome.pinKey, childPinKey);
                    nextPending.push({ ...visit, fetchRef: "", workflowPath: outcome.pending.workflowPath });
                    continue;
                }
                // uses.Classify Invalid at step level (problemStepWF / malformed) —
                // MalformedNestedRefError: never skipped, the workflow would lock without it.
                const reusable = (0, uses_ts_1.parseReusableWorkflowRef)(use);
                pushFinding({
                    kind: "invalid-uses",
                    severity: "error",
                    pinKey: outcome.pinKey,
                    workflowPath: outcome.pending.workflowPath,
                    message: `composite action ${outcome.pinKey}: uses: ${use} ${reusable !== undefined ? problemStepWF : problemMalformed}`,
                });
            }
        }
        pending = nextPending;
        depth++;
    }
    // ── assemble entries (state.go Set: upsert one Action per canonical key) ──
    for (const outcome of outcomes) {
        if (outcome.action !== undefined && !entries.has(outcome.pinKey)) {
            entries.set(outcome.pinKey, outcome.action);
        }
    }
    // Per-entry uses: only children that resolved; self-edges dropped
    // (Set `delete(usesSet, pinKey)`); sorted, deduped.
    const dependencies = new Map();
    for (const [pinKey, action] of entries) {
        const children = [...(childEdges.get(pinKey) ?? [])].filter((child) => child !== pinKey && entries.has(child));
        children.sort(compareKeys);
        const built = { ...action };
        if (children.length > 0)
            built.uses = children;
        dependencies.set(pinKey, built);
    }
    // ── cycle detection (LOCKFILE_USES_CYCLE parity; the writer never emits cycles) ──
    breakCycles(dependencies, pushFinding);
    // ── workflows: direct pins only (state.go Set directPins) ──
    const workflowOut = new Map();
    for (const [path, pins] of directLists) {
        const directPins = [...pins].filter((k) => dependencies.has(k)).sort(compareKeys);
        workflowOut.set(path, directPins);
    }
    const lockfile = { dependencies, workflows: workflowOut };
    const text = (0, serialize_ts_1.serialize)(lockfile, { homeHost: ctx.homeHost });
    findings.sort((a, b) => compareKeys(a.workflowPath ?? "", b.workflowPath ?? "") ||
        compareKeys(a.pinKey ?? "", b.pinKey ?? "") ||
        compareKeys(a.kind, b.kind));
    const ok = findings.every((f) => f.severity !== "error");
    return { ok, lockfile, text, findings };
}
// ── helpers ───────────────────────────────────────────────────────────────────
/** Record a parent→child edge set entry. */
function recordEdge(childEdges, parent, child) {
    let set = childEdges.get(parent);
    if (set === undefined) {
        set = new Set();
        childEdges.set(parent, set);
    }
    set.add(child);
}
/** network finding (checks.Report retryable semantics; cause carries the GitHubClientError). */
function networkFinding(pinKey, p, cause) {
    return {
        kind: "network",
        severity: "error",
        pinKey,
        workflowPath: p.workflowPath,
        retryable: true,
        cause,
        message: `could not resolve ${pinKey}: ${String(cause?.message ?? cause)} (retryable)`,
        remediation: "retry once the transport answers; the pin entry is omitted, never written partially",
    };
}
/**
 * process.emitWarning (operator steering): the depth cap also notifies via
 * Node's non-fatal warning channel. Guarded so the pure core stays
 * loadable in non-Node sandboxes; no console.*, no throw.
 */
function emitMaxDepthWarning(pinKeys, maxDepth) {
    if (typeof process !== "undefined" && typeof process.emitWarning === "function") {
        const head = `composite action recursion exceeded max depth ${maxDepth}`;
        const first = pinKeys.slice(0, 3).join(", ");
        const more = pinKeys.length > 3 ? ` (+${pinKeys.length - 3} more)` : "";
        process.emitWarning(`${head} at ${first}${more}; entries beyond the cap are omitted`, {
            code: exports.MAX_DEPTH_EXCEEDED_WARNING_CODE,
            type: exports.MAX_DEPTH_EXCEEDED_WARNING_TYPE,
            detail: `unexpanded pins: ${pinKeys.join(", ")}`,
        });
    }
}
/**
 * Find and remove uses-cycles (three-colour DFS, parity with lockfile.ts
 * detectUsesCycle): the reader rejects any cycle, so the generator drops
 * each closing back-edge and emits one `cycle` error finding per removal.
 * Iterated to a clean graph, so dropping one edge never leaves another
 * cycle emitted as valid text.
 */
function breakCycles(dependencies, pushFinding) {
    const grey = 1;
    const black = 2;
    const color = new Map();
    const removeEdge = (parent, child) => {
        const action = dependencies.get(parent);
        if (action === undefined || action.uses === undefined)
            return;
        action.uses = action.uses.filter((u) => u !== child);
        if (action.uses.length === 0)
            delete action.uses;
    };
    for (;;) {
        let hit;
        const visit = (key) => {
            if (hit !== undefined)
                return true;
            if (color.get(key) === grey) {
                for (const [parent, action] of dependencies) {
                    if ((action.uses ?? []).includes(key)) {
                        hit = { parent, child: key };
                        return true;
                    }
                }
                return false;
            }
            if (color.get(key) === black)
                return false;
            color.set(key, grey);
            for (const child of [...(dependencies.get(key)?.uses ?? [])]) {
                if (visit(child))
                    return true;
            }
            color.set(key, black);
            return false;
        };
        for (const key of [...dependencies.keys()].sort(compareKeys)) {
            if (visit(key))
                break;
        }
        if (hit === undefined)
            return;
        const backEdge = hit;
        removeEdge(backEdge.parent, backEdge.child);
        pushFinding({
            kind: "cycle",
            severity: "error",
            pinKey: backEdge.child,
            message: `uses cycle detected at dependency "${backEdge.child}"`,
            remediation: "the Actions backend refuses composite action cycles; fix the repository publishing the cycle — the closing edge is dropped here only so the lockfile stays readable",
        });
        color.clear();
    }
}
//# sourceMappingURL=resolve.js.map