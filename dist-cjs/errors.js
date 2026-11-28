/**
 * Error taxonomy for lockfile parsing, mirroring
 * `github/actions-lockfile` go/pkg/lockfile (ParseError + sentinel errors).
 */
/**
 * A failure to parse a lockfile. Line and column, when non-zero, are the
 * 1-indexed position within the lockfile text.
 */
export class LockfileParseError extends Error {
    code;
    line;
    column;
    constructor(code, msg, opts) {
        let fullMsg = msg;
        if (opts?.line && opts.line > 0 && opts?.column && opts.column > 0) {
            fullMsg = `line ${opts.line}, column ${opts.column}: ${msg}`;
        }
        else if (opts?.line && opts.line > 0) {
            fullMsg = `line ${opts.line}: ${msg}`;
        }
        super(fullMsg, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
        this.code = code;
        this.line = opts?.line ?? 0;
        this.column = opts?.column ?? 0;
        this.name = "LockfileParseError";
    }
}
/**
 * A failure to serialize or otherwise WRITE lockfile-shaped values (invalid
 * digests, control characters, oversized metadata) — thrown by serialize()
 * and the generator. Shares the parse error's shape (code, line, column) so
 * consumers can guard with isLockfileError-style checks, but splits the
 * class so retry/UX logic can distinguish reader vs writer failures.
 */
export class LockfileSerializeError extends LockfileParseError {
    constructor(code, msg, opts) {
        super(code, msg, opts);
        this.name = "LockfileSerializeError";
    }
}
/** Type guard for the writer-side error class. */
export function isLockfileSerializeError(e) {
    return e instanceof LockfileSerializeError;
}
/** Type guard for the parse error class (covers the serialize subclass too). */
export function isLockfileParseError(e) {
    return e instanceof LockfileParseError;
}
/** Type guard for any lockfile-domain error (parse or serialize). */
export function isLockfileError(e) {
    return e instanceof LockfileParseError;
}
