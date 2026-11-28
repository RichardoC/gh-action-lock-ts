/**
 * action.yml / action.yaml metadata parsing, ported from
 * `github/actions-lockfile` go/pkg/lockfile/action_meta.go (MIT).
 *
 * Pure core: bytes in, value out; no fs/network. The resolver
 * (src/github/resolve.ts) is the only consumer in this library.
 *
 * Divergence from ParseActionMeta, recorded here deliberately: the Go
 * function reports malformed YAML and oversize inputs as errors; this port
 * separates them — an input over {@link MAX_ACTION_META_SIZE} throws a
 * typed {@link LockfileParseError} (mirroring the reader's MAX_PARSE_SIZE
 * behavior in lockfile.ts), while YAML-level failures are returned as
 * `{ invalid: true, reason }` values so a caller resolving many actions can
 * degrade per-ref instead of catching.
 *
 * Ports, per rule (action_meta.go):
 *   - ParseActionMeta: 1 MiB cap, yaml decode, yaml.Unmarshal's
 *     single-document rule, the runs.using switch (composite > step uses;
 *     docker; "node" prefix; anything else non-composite), and the
 *     skip-empty-step rule (`if step.Uses == "" { continue }`).
 *   - rejectYAMLAnchors: anchors and aliases are rejected with the Go
 *     message, anchored at the offending node's line. action.yml does not
 *     use anchors, so their presence is a mistake or an attempted exploit.
 */

import { isAlias, isMap, isScalar, isSeq, LineCounter, parseAllDocuments, Scalar, YAMLMap, type Node, type Pair } from "yaml";

import { LockfileSerializeError } from "./errors.ts";

/**
 * Maximum byte length parseActionMeta accepts
 * (action_meta.go MaxActionMetaSize). action.yml files in the wild are
 * well under 1 MiB.
 */
export const MAX_ACTION_META_SIZE = 1 << 20;

/**
 * The parsed subset of action.yml relevant to dependency resolution.
 * Composite actions carry their ordered step `uses:` strings exactly as
 * written (expressions, docker images, and local paths included); they are
 * classified by the resolver, never here. Non-composite actions use nothing.
 */
export type ActionMeta =
  /** runs.using: composite — ordered step `uses:` strings as written. */
  | { readonly composite: true; readonly uses: readonly string[] }
  /** Any other runs.using (docker, "node*", unknown) or no runs at all. */
  | { readonly composite: false; readonly uses: readonly [] }
  /** Malformed YAML / rejected anchors. `reason` carries the Go error text. */
  | { readonly invalid: true; readonly reason: string };

/**
 * Parse the contents of an action.yml or action.yaml file
 * (action_meta.go ParseActionMeta). Throws a typed
 * {@link LockfileParseError} (code LOCKFILE_ACTION_META_TOO_LARGE) when the
 * input exceeds {@link MAX_ACTION_META_SIZE}; every other failure is
 * returned as `{ invalid: true, reason }`. Unknown runs.using values parse
 * as non-composite rather than failing, exactly like the Go switch.
 */
export function parseActionMeta(contents: string): ActionMeta {
  if (typeof contents !== "string") {
    // Go: yaml.Unmarshal on non-bytes; unreachable for the Go caller but
    // this is a public boundary, so degrade to the invalid value.
    return { invalid: true, reason: "parsing action metadata: contents must be a string" };
  }
  let bytes = contents.length;
  if (contents.length > MAX_ACTION_META_SIZE / 4) {
    bytes = new TextEncoder().encode(contents).length;
  }
  if (bytes > MAX_ACTION_META_SIZE) {
    throw new LockfileSerializeError(
      "LOCKFILE_ACTION_META_TOO_LARGE",
      `action metadata too large: ${bytes} bytes (max ${MAX_ACTION_META_SIZE})`,
    );
  }

  const lc = new LineCounter();
  const docs = parseAllDocuments(contents, { lineCounter: lc, uniqueKeys: true });
  // gopkg.in/yaml.v3 Unmarshal: unexpected trailing documents are an error
  // ("expected a single document in the stream").
  if (docs.length > 1) {
    return { invalid: true, reason: "parsing action metadata: expected a single document in the stream" };
  }
  const doc = docs[0];
  if (doc === undefined) {
    return { invalid: true, reason: "parsing action metadata: expected a single document in the stream" };
  }
  const first = doc.errors[0];
  if (first !== undefined) {
    return { invalid: true, reason: `parsing action metadata: ${first.message}` };
  }
  const root = doc.contents;

  const anchorErr = rejectYAMLAnchors(lc.lineStarts ?? [], root);
  if (anchorErr !== undefined) return { invalid: true, reason: anchorErr };

  if (isScalar(root) && (root as Scalar).value === null) {
    return { composite: false, uses: [] };
  }
  if (!isMap(root)) {
    // yaml.v3 Decode: !!str/!!seq into the struct is a type error.
    return { invalid: true, reason: "parsing action metadata: cannot unmarshal document into action metadata struct" };
  }

  // Decode the shape yaml.v3's struct tags pull out: name, runs.using,
  // runs.steps[].uses. Type mismatches error like Decode does; missing keys
  // decode to zero values ("" / nil), never an error.
  const runsPair = entry("runs", root);
  let using = "";
  const stepUses: string[] = [];
  if (runsPair !== undefined) {
    const runs = runsPair.value as Node | null;
    if (isScalar(runs) && (runs as Scalar).value === null) {
      // null → zero struct: no runs, non-composite.
      return { composite: false, uses: [] };
    }
    if (!isMap(runs)) {
      return { invalid: true, reason: "parsing action metadata: cannot unmarshal `runs` into runs struct" };
    }
    const usingPair = entry("using", runs);
    if (usingPair !== undefined) {
      const v = usingPair.value as Node | null;
      if (isScalar(v) && (v as Scalar).value === null) using = "";
      else if (isScalar(v) && typeof (v as Scalar).value === "string") using = (v as Scalar).value as string;
      else return { invalid: true, reason: "parsing action metadata: cannot unmarshal `runs.using` into string" };
    }
    const stepsPair = entry("steps", runs);
    if (stepsPair !== undefined) {
      const steps = stepsPair.value as Node | null;
      if (isScalar(steps) && (steps as Scalar).value === null) {
        // zero value, nothing to walk
      } else if (!isSeq(steps)) {
        return { invalid: true, reason: "parsing action metadata: cannot unmarshal `runs.steps` into step sequence" };
      } else {
        for (const step of steps.items) {
          if (step === null || (isScalar(step) && (step as Scalar).value === null)) continue;
          if (!isMap(step)) {
            return { invalid: true, reason: "parsing action metadata: cannot unmarshal step into step struct" };
          }
          const usesPair = entry("uses", step);
          if (usesPair === undefined) continue;
          const v = usesPair.value as Node | null;
          if (isScalar(v) && (v as Scalar).value === null) continue;
          if (!isScalar(v) || typeof (v as Scalar).value !== "string") {
            return { invalid: true, reason: "parsing action metadata: cannot unmarshal step `uses` into string" };
          }
          const use = (v as Scalar).value as string;
          if (use === "") continue; // action_meta.go: `if step.Uses == "" { continue }`
          stepUses.push(use);
        }
      }
    }
  }

  const normalized = using.trim().toLowerCase();
  if (normalized === "composite") {
    return { composite: true, uses: stepUses };
  }
  // docker / "node*" / anything else, including a missing runs.using —
  // Unknown is not an error (action_meta.go switch default).
  return { composite: false, uses: [] };
}

/**
 * rejectYAMLAnchors (action_meta.go): walk the whole node tree; an alias
 * node or an anchored node is rejected with the Go message at its line.
 */
function rejectYAMLAnchors(lineStarts: number[], node: unknown): string | undefined {
  if (node === null || node === undefined) return undefined;
  const n = node as { anchor?: unknown; range?: readonly number[] };
  const anchor = typeof n.anchor === "string" ? n.anchor : "";
  if (isAlias(node) || anchor !== "") {
    return `action.yml: YAML anchors and aliases are not supported (line ${lineOf(lineStarts, n.range)})`;
  }
  if (isMap(node)) {
    for (const pair of node.items) {
      const hit =
        rejectYAMLAnchors(lineStarts, (pair as Pair).key) ?? rejectYAMLAnchors(lineStarts, (pair as Pair).value);
      if (hit !== undefined) return hit;
    }
  } else if (isSeq(node)) {
    for (const item of node.items) {
      const hit = rejectYAMLAnchors(lineStarts, item);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

/** 1-indexed line of a node range start, matching yaml.v3's Node.Line. */
function lineOf(lineStarts: number[], range: readonly number[] | undefined): number {
  const start = Array.isArray(range) ? range[0] : -1;
  if (typeof start !== "number" || start < 0 || lineStarts.length === 0) return 0;
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid]! <= start) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/** First pair whose key equals `key` as a scalar string. */
function entry(key: string, map: unknown): Pair | undefined {
  if (!isMap(map)) return undefined;
  for (const pair of (map as YAMLMap).items) {
    if (isScalar(pair.key) && String((pair.key as Scalar).value) === key) return pair;
  }
  return undefined;
}
