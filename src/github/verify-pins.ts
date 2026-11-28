/**
 * Online pin verification for extension-style use: for every lockfile
 * dependency, re-resolve the recorded ref on GitHub and compare the
 * resulting commit with the recorded digest, and re-check the repository's
 * numeric identity.
 *
 * This is a deliberately simplified check relative to `gh actions-lock`'s
 * full runner-parity pass (internal/pipeline/parity.go, which peels tag
 * objects, walks the Compare API for ancestry, and reverse-looks-up moved
 * tags via internal/resolve/pick.go's tag/branch picking). Full parity —
 * ref-moved/unreachable-pin discrimination, tag-commit-mismatch on exact
 * release tags, repo rename detection by canonical name — is future M2
 * work; the finding vocabulary below is chosen so those categories can be
 * added without re-shaping the result.
 *
 * Divergence: the check ignores a per-entry `hostname` field and verifies
 * every entry through the single injected client; a lockfile that pins
 * more than one GitHub instance must be split per client by the caller.
 *
 * Ports, in part:
 *   - moved-ref: checks.MisleadingSHA checkRefMovedAndForgery + MarkRefMoved
 *     (internal/pipeline/checks/misleading.go) — the observed-commit
 *     mismatch; the ancestry upgrade to unreachable-pin (Compare API,
 *     ghapi.CompareCommits) is the M2 part.
 *   - commit-mismatch: comparisons are EqualFold over hex digests
 *     (lockedPin.SHA / MarkRefMoved), the same rule parity applies to
 *     fully-qualified SHA keys.
 *   - transfer: parity.go's idChanged → RepoReplaced (repo ID differs:
 *     error) and the same-repo-ID rename/transfer class of RepoRenamed
 *     (warning; parity detects it by full_name, our client surface only
 *     carries numeric identity, so a recorded owner_id that now differs
 *     flags it).
 *   - unresolvable: diagnose.go missingRefs/resolveErrFinding — a ref
 *     missing while the repo is still readable is reported differently
 *     from the repo itself being gone, and a transport GitHub never
 *     answered is marked retryable (checks.ReachabilityUnknown).
 */

import type { Action, Lockfile } from "../lockfile.ts";
import { isFullSha, parsePin, shortSha } from "../pin.ts";
import type { GitHubClient, RepoIdentity, ResolvedRef } from "./client.ts";

/** Machine-readable finding kinds. */
export type VerifyPinsFindingKind =
  /** The recorded tag/branch now resolves to a different commit (Go: ref-moved, warning). */
  | "moved-ref"
  /** A fully-qualified SHA key that resolves to a different commit than the recorded digest (error). */
  | "commit-mismatch"
  /** The repository's numeric identity changed vs. the record (Go: repo-replaced / repo-renamed). */
  | "transfer"
  /** The ref or repository could not be resolved at all (Go: ref-missing / repo-unavailable). */
  | "unresolvable";

export type VerifyPinsSeverity = "error" | "warning";

/** One per-dependency verification finding. */
export interface VerifyPinsFinding {
  readonly kind: VerifyPinsFindingKind;
  readonly severity: VerifyPinsSeverity;
  /** The dependency entry's canonical pin key. */
  readonly pinKey: string;
  /** What the lockfile records (commit digest or ref), as relevant to the finding. */
  readonly expected?: string;
  /** What GitHub currently answers (observed commit or identity component). */
  readonly actual?: string;
  /** True when GitHub didn't answer (outage or rate limit) and a retry may clear the finding. */
  readonly retryable?: boolean;
  /** Human-facing description; the Go analog is named in the kind docs. */
  readonly message: string;
  readonly remediation?: string;
}

export interface VerifyPinsResult {
  /** True when no finding carries severity "error". */
  readonly ok: boolean;
  /**
   * Findings in the lockfile's dependency order (deterministic regardless
   * of request completion order), each entry contributing at most one
   * finding per failed check in the order unresolvable → transfer →
   * commit-mismatch / moved-ref.
   */
  readonly findings: readonly VerifyPinsFinding[];
}

export interface VerifyPinsOptions {
  /** Bounded concurrency; default 5, minimum 1. */
  readonly concurrency?: number;
}

/** Maximum simultaneous API dependencies (matches the Go source's bounded pools). */
const DEFAULT_CONCURRENCY = 5;

/**
 * The hex tail of an "algo-hex" digest (lockedPin.SHA): everything after
 * the first "-", or the whole string when no "-" — compared case-blind
 * everywhere (commit SHAs are hex either way; parity compares Go strings
 * with EqualFold).
 */
function digestHex(commit: string | undefined): string | undefined {
  if (commit === undefined || commit === "") return undefined;
  const idx = commit.indexOf("-");
  const hex = idx < 0 ? commit : commit.slice(idx + 1);
  return hex === "" ? undefined : hex.toLowerCase();
}

/** Bounded worker pool; work receives each item with its input index. */
async function runPool<T>(items: readonly T[], concurrency: number, work: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const workers: Promise<void>[] = [];
  const width = Math.max(1, Math.min(concurrency, items.length));
  for (let w = 0; w < width; w++) {
    workers.push(
      (async () => {
        for (;;) {
          const i = next++;
          if (i >= items.length) return;
          await work(items[i]!, i);
        }
      })(),
    );
  }
  await Promise.all(workers);
}

/**
 * Verify every lockfile dependency against GitHub through the injected
 * client. Returns a promise resolving once all dependencies are checked
 * (the result is fully determined, so no streaming variant is offered).
 *
 * Per dependency (misleading.go + parity.go, scoped as documented above):
 *  1. A symbolic recorded ref is re-resolved; a commit mismatch is a
 *     "moved-ref" warning (Go: ref-moved). An exact-tag mismatch Go
 *     further classifies as tag-commit-mismatch error; that split is M2.
 *  2. A full-SHA key ref is confirmed to exist and to match the recorded
 *     digest; a different commit is a "commit-mismatch" error.
 *  3. owner_id/repo_id are compared against /repos/{owner}/{repo}; a
 *     changed repo_id is a "transfer" error (Go: repo-replaced), a changed
 *     owner_id with the repo_id intact is a "transfer" warning (the
 *     runner follows the transfer redirect).
 *  4. Failures are "unresolvable": a ref missing inside a readable repo
 *     vs. the repo gone are distinguished where possible; transport
 *     errors carry `retryable: true`.
 */
export async function verifyPins(
  lockfile: Lockfile,
  client: GitHubClient,
  opts: VerifyPinsOptions = {},
): Promise<VerifyPinsResult> {
  const concurrency = Math.max(1, opts.concurrency ?? DEFAULT_CONCURRENCY);

  // Deterministic output order: the entry set is frozen before any I/O.
  const entries: [string, Action][] = [...lockfile.dependencies.entries()];
  const perEntry: VerifyPinsFinding[][] = entries.map(() => []);

  // One identity request per repository per run, shared across entries
  // (ghapi coalesces the same way via repoMetadata singleflight).
  const identities = new Map<string, Promise<RepoIdentity | undefined>>();
  const identityOf = (owner: string, repo: string) => {
    const k = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
    let p = identities.get(k);
    if (p === undefined) {
      p = client.repoIdentity(owner, repo);
      // Never let one concurrent caller's rejection poison later awaiters.
      identities.set(k, p);
      void p.catch(() => undefined);
    }
    return p;
  };

  await runPool(entries, concurrency, async ([key, action], index) => {
    const pin = parsePin(key);
    // The parser already rejects unparsable keys; skip defensively.
    if (pin === undefined) return;

    const owner = pin.owner;
    const repo = pin.repo;
    const nwo = `${owner}/${repo}`;
    const isShaKey = isFullSha(pin.ref);
    // The reference to re-resolve: the recorded body ref for symbolic
    // entries (checks/structural.go rejectKeyRefMismatch keeps it equal to
    // the key), the key SHA itself for full-SHA keys.
    const refToResolve = isShaKey ? pin.ref : action.ref ?? pin.ref;

    let resolved: ResolvedRef | undefined;
    try {
      resolved = await client.resolveRef(owner, repo, refToResolve);
    } catch (cause) {
      // GitHub didn't answer definitively (checks.ReachabilityUnknown).
      perEntry[index]!.push({
        kind: "unresolvable",
        severity: "error",
        pinKey: key,
        retryable: true,
        message: `could not verify locked ${key}: ${String((cause as Error | undefined)?.message ?? cause)}`,
      });
      return;
    }

    if (resolved === undefined) {
      // Definitively not found. Distinguish a missing ref inside a
      // readable repo from the repo itself being gone (diagnose.go
      // missingRefDetail vs parity.go RepoUnavailable).
      let repoGone = false;
      try {
        const identity = await identityOf(owner, repo);
        if (identity === undefined) repoGone = true;
      } catch {
        repoGone = true;
      }
      const message = isShaKey
        ? `commit ${shortSha(pin.ref)} does not exist or is not reachable in ${nwo}`
        : repoGone
          ? `${nwo} is missing or not visible to this token`
          : `ref ${refToResolve} does not exist in ${nwo}`;
      const remediation = repoGone
        ? "if the repository moved or was deleted, update `uses:` and run `gh actions-lock`"
        : isShaKey
          ? `pin a commit that exists in ${nwo}, or point \`uses:\` at a tag or branch`
          : `point \`uses:\` at a tag or branch that exists in ${nwo}`;
      perEntry[index]!.push({
        kind: "unresolvable",
        severity: "error",
        pinKey: key,
        expected: refToResolve,
        message,
        remediation,
      });
      return;
    }

    // Identity check (parity.go idChanged → RepoReplaced / RepoRenamed).
    if (action.owner_id !== undefined || action.repo_id !== undefined) {
      let identity: RepoIdentity | undefined;
      let identityFailed = false;
      try {
        identity = await identityOf(owner, repo);
      } catch (cause) {
        identityFailed = true;
        perEntry[index]!.push({
          kind: "unresolvable",
          severity: "error",
          pinKey: key,
          retryable: true,
          message: `could not verify repository identity of ${nwo}: ${String((cause as Error | undefined)?.message ?? cause)}`,
        });
      }
      if (!identityFailed) {
        if (identity === undefined) {
          perEntry[index]!.push({
            kind: "unresolvable",
            severity: "error",
            pinKey: key,
            message: `${nwo} is missing or not visible to this token`,
            remediation: "if the repository moved or was deleted, update `uses:` and run `gh actions-lock`",
          });
        } else if (action.repo_id !== undefined && identity.repoId !== action.repo_id) {
          // parity.go: repo ID changed — the name was taken over.
          perEntry[index]!.push({
            kind: "transfer",
            severity: "error",
            pinKey: key,
            expected: String(action.repo_id),
            actual: String(identity.repoId),
            message: `${nwo} now resolves to a different repository than the one locked (repo ID ${identity.repoId}, locked ${action.repo_id})`,
            remediation:
              "do not trust it: the locked repository was deleted and its name taken over, possibly by an attacker. Point `uses:` at a repository you have verified",
          });
        } else if (action.owner_id !== undefined && identity.ownerId !== action.owner_id) {
          // Same repo ID, different owning account: transferred; the runner
          // follows the redirect (parity.go RepoRenamed — a warning).
          perEntry[index]!.push({
            kind: "transfer",
            severity: "warning",
            pinKey: key,
            expected: String(action.owner_id),
            actual: String(identity.ownerId),
            message: `${nwo} was transferred to a different owner (owner ID ${identity.ownerId}, locked ${action.owner_id}); the runner follows the redirect while the repo ID matches`,
            remediation: "run `gh actions-lock` to refresh the lock entry",
          });
        }
      }
    }

    // Commit comparison. A ref that exists but peels to no commit
    // (a tree/blob target) can never be pinned by the backend.
    if (resolved.commit === "") {
      perEntry[index]!.push({
        kind: "unresolvable",
        severity: "error",
        pinKey: key,
        expected: refToResolve,
        message: `ref ${refToResolve} of ${nwo} does not point at a commit; the Actions backend will reject this pin`,
        remediation: "point `uses:` at a tag or branch that exists, then run `gh actions-lock`",
      });
      return;
    }

    const recorded = digestHex(action.commit);
    if (recorded === undefined) return; // nothing recorded to compare

    const observed = resolved.commit.toLowerCase();
    if (observed === recorded) return;

    if (isShaKey) {
      // Fully-qualified SHA key: the resolved commit must be the named
      // commit itself (checks.MisleadingSHA's resolution rule, applied to
      // the entry key as the task's commit-mismatch category).
      perEntry[index]!.push({
        kind: "commit-mismatch",
        severity: "error",
        pinKey: key,
        expected: recorded,
        actual: observed,
        message: `pin ${key} names commit ${shortSha(pin.ref)} but it resolves to ${shortSha(observed)}`,
        remediation: "investigate — the ref may be a tag named after a SHA, not the SHA itself",
      });
      return;
    }
    // MarkRefMoved detail (misleading.go): the recorded ref now points
    // elsewhere. The Compare-API ancestry upgrade to unreachable-pin
    // (error) is M2; the tag-commit-mismatch fork for exact release
    // tags is likewise M2.
    perEntry[index]!.push({
      kind: "moved-ref",
      severity: "warning",
      pinKey: key,
      expected: recorded,
      actual: observed,
      message: `ref ${refToResolve} now resolves to ${shortSha(observed)}, lockfile pins ${shortSha(recorded)}`,
      remediation: "run `gh actions-lock --relock` to refresh the lock entry",
    });
  });

  const findings: VerifyPinsFinding[] = [];
  for (const group of perEntry) findings.push(...group);
  const ok = findings.every((f) => f.severity !== "error");
  return { ok, findings };
}
