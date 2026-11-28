/**
 * Name-With-Owner splitting, ported from
 * `github/actions-lockfile` go/pkg/lockfile/nwo.go (MIT).
 */
/**
 * Split an owner/repo (Name-With-Owner) string into its two components.
 * Returns undefined when either segment is missing: the empty string, no
 * slash, a leading slash, or a trailing slash.
 *
 * For inputs with extra segments ("owner/repo/sub/..."), only the first two
 * are returned; the rest is dropped, matching the lockfile's repo-granularity
 * pin grammar.
 *
 * Does not validate the owner/repo character set — use
 * {@link parseActionRef} for a verbatim `uses:` value where stricter charset
 * rules apply.
 */
export declare function splitNwo(nwo: string): {
    owner: string;
    repo: string;
} | undefined;
