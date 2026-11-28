"use strict";
/**
 * Error taxonomy for lockfile parsing, mirroring
 * `github/actions-lockfile` go/pkg/lockfile (ParseError + sentinel errors).
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.LockfileSerializeError = exports.MaxDepthExceededError = exports.MAX_DEPTH_EXCEEDED_ERROR_CODE = exports.LockfileParseError = void 0;
exports.isMaxDepthExceededError = isMaxDepthExceededError;
exports.isLockfileSerializeError = isLockfileSerializeError;
exports.isLockfileParseError = isLockfileParseError;
exports.isLockfileError = isLockfileError;
/**
 * A failure to parse a lockfile. Line and column, when non-zero, are the
 * 1-indexed position within the lockfile text.
 */
class LockfileParseError extends Error {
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
exports.LockfileParseError = LockfileParseError;
/**
 * The composite-action recursion cap tripped during resolveLockfile.
 * Thrown ONLY in the default `onMaxDepthExceeded: "error"` policy; the
 * "finding" policy downgrades it to warning findings + one emitWarning.
 * Not part of LockfileErrorCode: resolution failures are not parse failures;
 * the constant mirrors MAX_DEPTH_EXCEEDED_WARNING_CODE for consistency.
 */
exports.MAX_DEPTH_EXCEEDED_ERROR_CODE = "GH_ACTION_LOCK_MAX_DEPTH_EXCEEDED";
/**
 * resolveLockfile failed because the composite-action DAG exceeded
 * opts.maxDepth. Carries the cap and the frontier pins (sorted, deduplicated)
 * so consumers can name exactly what went unexpanded.
 */
class MaxDepthExceededError extends Error {
    /** Fixed string constant: GH_ACTION_LOCK_MAX_DEPTH_EXCEEDED. */
    code = exports.MAX_DEPTH_EXCEEDED_ERROR_CODE;
    /** The depth cap that was exceeded (opts.maxDepth, default 10). */
    maxDepth;
    /** Pin keys queued for expansion when the cap tripped (sorted, unique). */
    frontierPins;
    constructor(maxDepth, frontierPins, message) {
        super(message ??
            `composite action recursion exceeded max depth ${maxDepth} (unexpanded: ${frontierPins.join(", ")}); raise opts.maxDepth if the DAG is legitimately deeper, or audit the chain for cycle-like structure`);
        this.maxDepth = maxDepth;
        this.frontierPins = frontierPins;
        this.name = "MaxDepthExceededError";
    }
}
exports.MaxDepthExceededError = MaxDepthExceededError;
/** Type guard for the resolveLockfile depth-cap error. */
function isMaxDepthExceededError(e) {
    return e instanceof MaxDepthExceededError;
}
/**
 * A failure to serialize or otherwise WRITE lockfile-shaped values (invalid
 * digests, control characters, oversized metadata) — thrown by serialize()
 * and the generator. Shares the parse error's shape (code, line, column) so
 * consumers can guard with isLockfileError-style checks, but splits the
 * class so retry/UX logic can distinguish reader vs writer failures.
 */
class LockfileSerializeError extends LockfileParseError {
    constructor(code, msg, opts) {
        super(code, msg, opts);
        this.name = "LockfileSerializeError";
    }
}
exports.LockfileSerializeError = LockfileSerializeError;
/** Type guard for the writer-side error class. */
function isLockfileSerializeError(e) {
    return e instanceof LockfileSerializeError;
}
/** Type guard for the parse error class (covers the serialize subclass too). */
function isLockfileParseError(e) {
    return e instanceof LockfileParseError;
}
/** Type guard for any lockfile-domain error (parse or serialize). */
function isLockfileError(e) {
    return e instanceof LockfileParseError;
}
//# sourceMappingURL=errors.js.map