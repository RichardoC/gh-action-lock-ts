/**
 * Workspace-local composite expansion for lockfile generation and coverage
 * verification. Pure core: all filesystem access is injected by the caller.
 *
 * A local composite has no lockfile dependency entry of its own. Every remote
 * action it reaches must instead appear in EACH calling workflow's own pin
 * list; a globally present dependencies entry is not sufficient for the
 * Actions runner. Nested `./` uses are workspace-root-relative, matching the
 * runner and gh-actions-lock's LocalActionRemoteUses.
 */

import { parseActionMeta } from "./action-meta.ts";
import { MaxDepthExceededError } from "./errors.ts";
import { isLocalReusableWorkflow } from "./uses.ts";
import type { ResolveLockfileFinding } from "./github/resolve.ts";
import type { WorkflowUses } from "./verify-local.ts";

/**
 * Read `<path>/action.yml` or `<path>/action.yaml` from the current workspace.
 * `path` is the normalized, repository-root-relative action DIRECTORY without
 * a leading `./`; the root action uses the empty string. Return undefined only
 * when neither manifest exists. Filesystem errors should be thrown and become
 * explicit local-action-unresolved findings.
 */
export type LocalActionYmlReader = (
  path: string,
  workflowPath: string,
) => Promise<string | undefined>;

export interface LocalCompositeExpansionOptions {
  /** Workspace-local manifest reader. Required when a workflow uses `./…`. */
  readonly readLocalActionYml?: LocalActionYmlReader;
  /**
   * Composite nesting cap. A direct local composite is depth 1, so maxDepth 0
   * intentionally resolves direct remote pins only. Default 10.
   */
  readonly maxDepth?: number;
  /** Default "error": throw MaxDepthExceededError; "finding": warn and stop that branch. */
  readonly onMaxDepthExceeded?: "error" | "finding";
}

export interface LocalCompositeExpansionResult {
  /** Original workflows with local action refs replaced by their reachable uses. */
  readonly workflows: readonly WorkflowUses[];
  /** Local traversal failures, cycles, and depth findings. */
  readonly findings: readonly ResolveLockfileFinding[];
}

/** Normalize a local action directory and reject escapes above the workspace. */
function normalizeLocalDirectory(raw: string): string | undefined {
  if (!raw.startsWith("./") || raw.includes("\0") || raw.includes("\\")) return undefined;
  const parts: string[] = [];
  for (const part of raw.slice(2).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return undefined;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join("/");
}

function displayLocal(path: string): string {
  return path === "" ? "./" : `./${path}`;
}

/**
 * Expand every workspace-local composite into the raw remote uses visible to
 * its caller. Local reusable-workflow refs (`./…/*.yml`) are not action
 * manifests and are preserved untouched. Unreadable local actions are errors:
 * silently omitting their dependencies would produce a lock the runner rejects.
 */
export async function expandLocalCompositeUses(
  workflows: readonly WorkflowUses[],
  options: LocalCompositeExpansionOptions = {},
): Promise<LocalCompositeExpansionResult> {
  const maxDepth = Math.max(0, options.maxDepth ?? 10);
  const policy = options.onMaxDepthExceeded ?? "error";
  const findings: ResolveLockfileFinding[] = [];
  const expandedWorkflows: WorkflowUses[] = [];

  for (const wf of workflows) {
    const output: string[] = [];
    const seenUses = new Set<string>();
    const addUse = (raw: string): void => {
      const key = raw.trim();
      if (seenUses.has(key)) return;
      seenUses.add(key);
      output.push(raw);
    };
    const completed = new Set<string>();
    const visiting: string[] = [];
    const depthFindings = new Set<string>();

    const visit = async (raw: string, depth: number): Promise<void> => {
      const path = normalizeLocalDirectory(raw.trim());
      if (path === undefined) {
        findings.push({
          kind: "local-action-unresolved",
          severity: "error",
          workflowPath: wf.path,
          message: `local action ${raw.trim()} escapes the repository workspace or has an invalid path`,
          remediation: "use a repository-root-relative ./ path inside the workspace",
        });
        return;
      }
      if (depth > maxDepth) {
        if (policy === "error") throw new MaxDepthExceededError(maxDepth, [displayLocal(path)]);
        if (!depthFindings.has(path)) {
          depthFindings.add(path);
          findings.push({
            kind: "max-depth-exceeded",
            severity: "warning",
            workflowPath: wf.path,
            message: `local composite action recursion exceeded max depth ${maxDepth} at ${displayLocal(path)}; deeper local dependencies are omitted`,
            remediation: "raise opts.maxDepth if the local composite chain is legitimately deeper",
          });
        }
        return;
      }
      if (visiting.includes(path)) {
        findings.push({
          kind: "cycle",
          severity: "warning",
          workflowPath: wf.path,
          message: `local composite action cycle: ${[...visiting, path].map(displayLocal).join(" -> ")}; closing back-edge dropped`,
        });
        return;
      }
      if (completed.has(path)) return;

      if (options.readLocalActionYml === undefined) {
        completed.add(path);
        findings.push({
          kind: "local-action-unresolved",
          severity: "error",
          workflowPath: wf.path,
          message: `cannot expand local action ${displayLocal(path)}: no readLocalActionYml hook was supplied`,
          remediation: "inject a workspace reader so action.yml/action.yaml dependencies cannot be omitted silently",
        });
        return;
      }

      visiting.push(path);
      let manifest: string | undefined;
      try {
        manifest = await options.readLocalActionYml(path, wf.path);
      } catch (cause) {
        findings.push({
          kind: "local-action-unresolved",
          severity: "error",
          workflowPath: wf.path,
          message: `cannot read action.yml or action.yaml for local action ${displayLocal(path)}: ${String((cause as Error | undefined)?.message ?? cause)}`,
          remediation: "make the local action manifest readable, then regenerate the lockfile",
          cause,
        });
        visiting.pop();
        completed.add(path);
        return;
      }
      if (manifest === undefined) {
        findings.push({
          kind: "local-action-unresolved",
          severity: "error",
          workflowPath: wf.path,
          message: `local action ${displayLocal(path)} has no action.yml or action.yaml in the repository workspace`,
          remediation:
            "if this path starts with an actions/checkout with.path prefix, that checkout cannot be assumed to be this repository; use the actual workspace-local action path or expand its remote dependencies explicitly",
        });
        visiting.pop();
        completed.add(path);
        return;
      }

      let meta;
      try {
        meta = parseActionMeta(manifest);
      } catch (cause) {
        findings.push({
          kind: "invalid-action-yml",
          severity: "error",
          workflowPath: wf.path,
          message: `action metadata for local action ${displayLocal(path)} is not usable: ${String((cause as Error | undefined)?.message ?? cause)}`,
          cause,
        });
        visiting.pop();
        completed.add(path);
        return;
      }
      if ("invalid" in meta) {
        findings.push({
          kind: "invalid-action-yml",
          severity: "error",
          workflowPath: wf.path,
          message: `action metadata for local action ${displayLocal(path)} is invalid: ${meta.reason}`,
          remediation: "fix the local action.yml/action.yaml, then regenerate the lockfile",
        });
        visiting.pop();
        completed.add(path);
        return;
      }
      if (meta.composite) {
        for (const rawUse of meta.uses) {
          const use = rawUse.trim();
          if (use === "") continue;
          if (use.startsWith("./") && !isLocalReusableWorkflow(use)) {
            await visit(use, depth + 1);
          } else {
            addUse(use);
          }
        }
      }
      visiting.pop();
      completed.add(path);
    };

    // Keep direct non-local uses in their original order. Expanded local uses
    // replace the local ref in-place only conceptually; serialization sorts
    // the final pin keys, so appending discoveries is deterministic.
    for (const raw of wf.uses) {
      const use = raw.trim();
      if (use.startsWith("./") && !isLocalReusableWorkflow(use)) {
        await visit(use, 1);
      } else {
        addUse(raw);
      }
    }
    expandedWorkflows.push({ path: wf.path, uses: output });
  }

  return { workflows: expandedWorkflows, findings };
}
