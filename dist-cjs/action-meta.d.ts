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
/**
 * Maximum byte length parseActionMeta accepts
 * (action_meta.go MaxActionMetaSize). action.yml files in the wild are
 * well under 1 MiB.
 */
export declare const MAX_ACTION_META_SIZE: number;
/**
 * The parsed subset of action.yml relevant to dependency resolution.
 * Composite actions carry their ordered step `uses:` strings exactly as
 * written (expressions, docker images, and local paths included); they are
 * classified by the resolver, never here. Non-composite actions use nothing.
 */
export type ActionMeta = 
/** runs.using: composite — ordered step `uses:` strings as written. */
{
    readonly composite: true;
    readonly uses: readonly string[];
}
/** Any other runs.using (docker, "node*", unknown) or no runs at all. */
 | {
    readonly composite: false;
    readonly uses: readonly [];
}
/** Malformed YAML / rejected anchors. `reason` carries the Go error text. */
 | {
    readonly invalid: true;
    readonly reason: string;
};
/**
 * Parse the contents of an action.yml or action.yaml file
 * (action_meta.go ParseActionMeta). Throws a typed
 * {@link LockfileParseError} (code LOCKFILE_ACTION_META_TOO_LARGE) when the
 * input exceeds {@link MAX_ACTION_META_SIZE}; every other failure is
 * returned as `{ invalid: true, reason }`. Unknown runs.using values parse
 * as non-composite rather than failing, exactly like the Go switch.
 */
export declare function parseActionMeta(contents: string): ActionMeta;
