"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.MAX_ACTION_META_SIZE = void 0;
exports.parseActionMeta = parseActionMeta;
const yaml_1 = require("yaml");
const errors_ts_1 = require("./errors.js");
/**
 * Maximum byte length parseActionMeta accepts
 * (action_meta.go MaxActionMetaSize). action.yml files in the wild are
 * well under 1 MiB.
 */
exports.MAX_ACTION_META_SIZE = 1 << 20;
/**
 * Parse the contents of an action.yml or action.yaml file
 * (action_meta.go ParseActionMeta). Throws a typed
 * {@link LockfileParseError} (code LOCKFILE_ACTION_META_TOO_LARGE) when the
 * input exceeds {@link MAX_ACTION_META_SIZE}; every other failure is
 * returned as `{ invalid: true, reason }`. Unknown runs.using values parse
 * as non-composite rather than failing, exactly like the Go switch.
 */
function parseActionMeta(contents) {
    if (typeof contents !== "string") {
        // Go: yaml.Unmarshal on non-bytes; unreachable for the Go caller but
        // this is a public boundary, so degrade to the invalid value.
        return { invalid: true, reason: "parsing action metadata: contents must be a string" };
    }
    let bytes = contents.length;
    if (contents.length > exports.MAX_ACTION_META_SIZE / 4) {
        bytes = new TextEncoder().encode(contents).length;
    }
    if (bytes > exports.MAX_ACTION_META_SIZE) {
        throw new errors_ts_1.LockfileSerializeError("LOCKFILE_ACTION_META_TOO_LARGE", `action metadata too large: ${bytes} bytes (max ${exports.MAX_ACTION_META_SIZE})`);
    }
    const lc = new yaml_1.LineCounter();
    const docs = (0, yaml_1.parseAllDocuments)(contents, { lineCounter: lc, uniqueKeys: true });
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
    if (anchorErr !== undefined)
        return { invalid: true, reason: anchorErr };
    if ((0, yaml_1.isScalar)(root) && root.value === null) {
        return { composite: false, uses: [] };
    }
    if (!(0, yaml_1.isMap)(root)) {
        // yaml.v3 Decode: !!str/!!seq into the struct is a type error.
        return { invalid: true, reason: "parsing action metadata: cannot unmarshal document into action metadata struct" };
    }
    // Decode the shape yaml.v3's struct tags pull out: name, runs.using,
    // runs.steps[].uses. Type mismatches error like Decode does; missing keys
    // decode to zero values ("" / nil), never an error.
    const runsPair = entry("runs", root);
    let using = "";
    const stepUses = [];
    if (runsPair !== undefined) {
        const runs = runsPair.value;
        if ((0, yaml_1.isScalar)(runs) && runs.value === null) {
            // null → zero struct: no runs, non-composite.
            return { composite: false, uses: [] };
        }
        if (!(0, yaml_1.isMap)(runs)) {
            return { invalid: true, reason: "parsing action metadata: cannot unmarshal `runs` into runs struct" };
        }
        const usingPair = entry("using", runs);
        if (usingPair !== undefined) {
            const v = usingPair.value;
            if ((0, yaml_1.isScalar)(v) && v.value === null)
                using = "";
            else if ((0, yaml_1.isScalar)(v) && typeof v.value === "string")
                using = v.value;
            else
                return { invalid: true, reason: "parsing action metadata: cannot unmarshal `runs.using` into string" };
        }
        const stepsPair = entry("steps", runs);
        if (stepsPair !== undefined) {
            const steps = stepsPair.value;
            if ((0, yaml_1.isScalar)(steps) && steps.value === null) {
                // zero value, nothing to walk
            }
            else if (!(0, yaml_1.isSeq)(steps)) {
                return { invalid: true, reason: "parsing action metadata: cannot unmarshal `runs.steps` into step sequence" };
            }
            else {
                for (const step of steps.items) {
                    if (step === null || ((0, yaml_1.isScalar)(step) && step.value === null))
                        continue;
                    if (!(0, yaml_1.isMap)(step)) {
                        return { invalid: true, reason: "parsing action metadata: cannot unmarshal step into step struct" };
                    }
                    const usesPair = entry("uses", step);
                    if (usesPair === undefined)
                        continue;
                    const v = usesPair.value;
                    if ((0, yaml_1.isScalar)(v) && v.value === null)
                        continue;
                    if (!(0, yaml_1.isScalar)(v) || typeof v.value !== "string") {
                        return { invalid: true, reason: "parsing action metadata: cannot unmarshal step `uses` into string" };
                    }
                    const use = v.value;
                    if (use === "")
                        continue; // action_meta.go: `if step.Uses == "" { continue }`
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
function rejectYAMLAnchors(lineStarts, node) {
    if (node === null || node === undefined)
        return undefined;
    const n = node;
    const anchor = typeof n.anchor === "string" ? n.anchor : "";
    if ((0, yaml_1.isAlias)(node) || anchor !== "") {
        return `action.yml: YAML anchors and aliases are not supported (line ${lineOf(lineStarts, n.range)})`;
    }
    if ((0, yaml_1.isMap)(node)) {
        for (const pair of node.items) {
            const hit = rejectYAMLAnchors(lineStarts, pair.key) ?? rejectYAMLAnchors(lineStarts, pair.value);
            if (hit !== undefined)
                return hit;
        }
    }
    else if ((0, yaml_1.isSeq)(node)) {
        for (const item of node.items) {
            const hit = rejectYAMLAnchors(lineStarts, item);
            if (hit !== undefined)
                return hit;
        }
    }
    return undefined;
}
/** 1-indexed line of a node range start, matching yaml.v3's Node.Line. */
function lineOf(lineStarts, range) {
    const start = Array.isArray(range) ? range[0] : -1;
    if (typeof start !== "number" || start < 0 || lineStarts.length === 0)
        return 0;
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (lineStarts[mid] <= start)
            lo = mid;
        else
            hi = mid - 1;
    }
    return lo + 1;
}
/** First pair whose key equals `key` as a scalar string. */
function entry(key, map) {
    if (!(0, yaml_1.isMap)(map))
        return undefined;
    for (const pair of map.items) {
        if ((0, yaml_1.isScalar)(pair.key) && String(pair.key.value) === key)
            return pair;
    }
    return undefined;
}
//# sourceMappingURL=action-meta.js.map