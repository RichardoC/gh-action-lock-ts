/**
 * `uses:` reference parsing, ported from
 * `github/actions-lockfile` go/pkg/lockfile/uses.go (MIT).
 *
 * Parses a workflow's `uses:` value into owner/repo[/path]@ref components,
 * classifying repository actions vs reusable workflow files, rejecting local
 * paths, docker images, expressions, and unsafe character sets.
 */

const SEGMENT_MAX_CODE = 0x10ffff;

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

export function actionRefNwo(a: ActionRef): string {
  if (a.owner === "" && a.repo === "") return "";
  return `${a.owner}/${a.repo}`;
}

/** owner/repo, or owner/repo/path when a sub-action path is present. */
export function actionRefFullName(a: ActionRef): string {
  return a.path !== "" ? `${a.owner}/${a.repo}/${a.path}` : `${a.owner}/${a.repo}`;
}

/** A parsed `uses:` reference to a reusable workflow file. */
export interface ReusableWorkflowRef {
  readonly owner: string;
  readonly repo: string;
  /** e.g. ".github/workflows/release.yml" */
  readonly path: string;
  readonly ref: string;
  readonly raw: string;
}

export function reusableWorkflowNwo(r: ReusableWorkflowRef): string {
  if (r.owner === "" && r.repo === "") return "";
  return `${r.owner}/${r.repo}`;
}

export function reusableWorkflowFullName(r: ReusableWorkflowRef): string {
  return `${r.owner}/${r.repo}/${r.path}`;
}

interface SplitRef {
  owner: string;
  repo: string;
  path: string;
  ref: string;
  raw: string;
}

/**
 * Parse a `uses:` string into an {@link ActionRef}. Returns undefined for
 * anything that is not a repository action — expression refs, local paths,
 * docker images, reusable workflow files, or any input whose components are
 * unsafe for the downstream URL/GraphQL builders.
 */
export function parseActionRef(uses: string): ActionRef | undefined {
  const parsed = splitUsesRef(uses);
  if (parsed === undefined) return undefined;
  // A YAML file under .github/workflows/ is never a repository action: the
  // direct-child form is a reusable workflow, anything nested is malformed.
  if (isWorkflowFile(parsed.path)) return undefined;
  return {
    owner: parsed.owner,
    repo: parsed.repo,
    path: parsed.path,
    ref: parsed.ref,
    raw: parsed.raw,
  };
}

/**
 * Parse the remote reusable-workflow `uses:` shape that parseActionRef
 * rejects: owner/repo/.github/workflows/<name>.yml@ref. Returns undefined for
 * anything else, including local reusable workflows
 * (./.github/workflows/... — use isLocalReusableWorkflow for those) and
 * nested paths, since reusable workflows must live directly under
 * .github/workflows/.
 */
export function parseReusableWorkflowRef(uses: string): ReusableWorkflowRef | undefined {
  const parsed = splitUsesRef(uses);
  if (parsed === undefined) return undefined;
  if (!isReusableWorkflow(parsed.path)) return undefined;
  return {
    owner: parsed.owner,
    repo: parsed.repo,
    path: parsed.path,
    ref: parsed.ref,
    raw: parsed.raw,
  };
}

/**
 * True when a local `uses:` value (starting with "./") names a reusable
 * workflow file rather than a composite action directory. Pass the raw,
 * untrimmed `uses:` string; the leading "./" must be present:
 *
 *   - "./.github/workflows/ci.yml"  → true  (local reusable workflow)
 *   - "./my-composite-action"       → false (local composite action)
 */
export function isLocalReusableWorkflow(localUses: string): boolean {
  return localUses.startsWith("./") && isYamlFile(localUses);
}

/**
 * Split a `uses:` value at the FIRST `@` (so a ref containing `@`, e.g. a
 * branch named "release@2024", stays intact), then validate the ref and
 * owner/repo[/path] segments. Does not classify the result as action vs
 * reusable workflow.
 */
function splitUsesRef(uses: string): SplitRef | undefined {
  uses = uses.trim();

  if (uses === "" || containsControlChars(uses)) return undefined;
  if (uses.startsWith("./")) return undefined;
  if (uses.startsWith("docker://")) return undefined;
  if (uses.includes("${")) return undefined;

  const atIdx = uses.indexOf("@");
  if (atIdx === -1 || atIdx === uses.length - 1) return undefined;
  const ref = uses.slice(atIdx + 1);
  if (!isValidRefValue(ref)) return undefined;

  const before = uses.slice(0, atIdx);
  const segments = splitMax(before, "/", 3);
  if (segments.length < 2 || segments[0] === "" || segments[1] === "") return undefined;
  if (!isValidSegment(segments[0]!) || !isValidSegment(segments[1]!)) return undefined;

  const parsed: SplitRef = {
    owner: segments[0]!,
    repo: segments[1]!,
    path: "",
    ref,
    raw: uses,
  };
  if (segments.length === 3) {
    if (!isValidPath(segments[2]!)) return undefined;
    parsed.path = segments[2]!;
  }

  return parsed;
}

/** str.split with a limit on segments, keeping the remainder in the last. */
function splitMax(s: string, sep: string, max: number): string[] {
  const parts = s.split(sep);
  if (parts.length <= max) return parts;
  const out = parts.slice(0, max - 1);
  out.push(parts.slice(max - 1).join(sep));
  return out;
}

function containsControlChars(s: string): boolean {
  for (const c of s) {
    const code = c.codePointAt(0) ?? SEGMENT_MAX_CODE;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Enforce the GitHub character set (alphanumerics, hyphens, underscores,
 * periods) for owner, repo, and path segments, keeping these values safe for
 * use in URL paths and GraphQL string literals. The whole-segment "." and
 * ".." are rejected.
 */
function isValidSegment(s: string): boolean {
  if (s === "" || s === "." || s === "..") return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const isAlnum =
      (c >= 0x61 && c <= 0x7a) || // a-z
      (c >= 0x41 && c <= 0x5a) || // A-Z
      (c >= 0x30 && c <= 0x39); // 0-9
    if (!(isAlnum || c === 0x2d || c === 0x5f || c === 0x2e)) return false; // - _ .
  }
  return true;
}

/** The ref (the part after @): non-empty, no colons. */
function isValidRefValue(ref: string): boolean {
  return ref !== "" && !ref.includes(":");
}

function isYamlFile(path: string): boolean {
  return path.endsWith(".yml") || path.endsWith(".yaml");
}

/** Validate a sub-directory path segment-by-segment with isValidSegment. */
function isValidPath(p: string): boolean {
  if (p === "") return false;
  for (const seg of p.split("/")) {
    if (!isValidSegment(seg)) return false;
  }
  return true;
}

/** True when a path points at a YAML file directly or nested under .github/workflows/. */
function isWorkflowFile(path: string): boolean {
  if (path === "") return false;
  if (!path.startsWith(".github/workflows/")) return false;
  return isYamlFile(path);
}

/** True when a path names a single YAML file directly under .github/workflows/. */
function isReusableWorkflow(path: string): boolean {
  const prefix = ".github/workflows/";
  if (!path.startsWith(prefix)) return false;
  const name = path.slice(prefix.length);
  if (name === "" || name.includes("/")) return false;
  return isYamlFile(name);
}
