/**
 * `uses:` reference parsing, ported from
 * `github/actions-lockfile` go/pkg/lockfile/uses.go (MIT).
 *
 * Parses a workflow's `uses:` value into owner/repo[/path]@ref components,
 * classifying repository actions vs reusable workflow files, rejecting local
 * paths, docker images, expressions, and unsafe character sets.
 */
/** A parsed `uses:` reference to a repository action. */
export interface ActionRef {
    /** e.g. "actions" */
    readonly owner: string;
    /** e.g. "checkout" */
    readonly repo: string;
    /** e.g. "save" for actions/cache/save@v4 */
    readonly path: string;
    /** Tag, branch, or full SHA as written after `@`. */
    readonly ref: string;
    /** Original `uses:` string (post-trim). */
    readonly raw: string;
}
export declare function actionRefNwo(a: ActionRef): string;
/** owner/repo, or owner/repo/path when a sub-action path is present. */
export declare function actionRefFullName(a: ActionRef): string;
/** A parsed `uses:` reference to a reusable workflow file. */
export interface ReusableWorkflowRef {
    readonly owner: string;
    readonly repo: string;
    /** e.g. ".github/workflows/release.yml" */
    readonly path: string;
    readonly ref: string;
    readonly raw: string;
}
export declare function reusableWorkflowNwo(r: ReusableWorkflowRef): string;
export declare function reusableWorkflowFullName(r: ReusableWorkflowRef): string;
/**
 * Parse a `uses:` string into an {@link ActionRef}. Returns undefined for
 * anything that is not a repository action — expression refs, local paths,
 * docker images, reusable workflow files, or any input whose components are
 * unsafe for the downstream URL/GraphQL builders.
 */
export declare function parseActionRef(uses: string): ActionRef | undefined;
/**
 * Parse the remote reusable-workflow `uses:` shape that parseActionRef
 * rejects: owner/repo/.github/workflows/<name>.yml@ref. Returns undefined for
 * anything else, including local reusable workflows
 * (./.github/workflows/... — use isLocalReusableWorkflow for those) and
 * nested paths, since reusable workflows must live directly under
 * .github/workflows/.
 */
export declare function parseReusableWorkflowRef(uses: string): ReusableWorkflowRef | undefined;
/**
 * True when a local `uses:` value (starting with "./") names a reusable
 * workflow file rather than a composite action directory. Pass the raw,
 * untrimmed `uses:` string; the leading "./" must be present:
 *
 *   - "./.github/workflows/ci.yml"  → true  (local reusable workflow)
 *   - "./my-composite-action"       → false (local composite action)
 */
export declare function isLocalReusableWorkflow(localUses: string): boolean;
