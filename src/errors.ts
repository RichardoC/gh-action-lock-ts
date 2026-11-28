/**
 * Error taxonomy for lockfile parsing, mirroring
 * `github/actions-lockfile` go/pkg/lockfile (ParseError + sentinel errors).
 */

/** Machine-readable error codes (superset of Go's sentinel errors). */
export type LockfileErrorCode =
  /** Input exceeds LOCKFILE_MAX_PARSE_SIZE. */
  | "LOCKFILE_TOO_LARGE"
  /** Low-level YAML syntax error. */
  | "LOCKFILE_YAML"
  /** Missing `version` field. */
  | "LOCKFILE_MISSING_VERSION"
  /** Version newer than the policy max (Go: ErrFutureVersion). */
  | "LOCKFILE_FUTURE_VERSION"
  /** Version older than the policy min (Go: ErrUnsupportedVersion). */
  | "LOCKFILE_UNSUPPORTED_VERSION"
  /** Unknown/garbage version string. */
  | "LOCKFILE_UNKNOWN_VERSION"
  /** Top-level key outside version/workflows/dependencies. */
  | "LOCKFILE_UNKNOWN_FILE_FIELD"
  /** Action key outside the version's allowed set. */
  | "LOCKFILE_UNKNOWN_ACTION_FIELD"
  /** Action mapping missing a required field. */
  | "LOCKFILE_MISSING_ACTION_FIELD"
  /** Action metadata for a dependency is not a mapping. */
  | "LOCKFILE_NOT_A_MAPPING"
  /** Duplicate key in the dependencies mapping. */
  | "LOCKFILE_DUPLICATE_KEY"
  /** Dependency key / uses entry / workflow pin is not a valid pin. */
  | "LOCKFILE_INVALID_PIN"
  /** Unsafe workflow path key (absolute, traversal, control chars, ...). */
  | "LOCKFILE_INVALID_WORKFLOW_PATH"
  /** Body ref disagrees with the pin key's ref. */
  | "LOCKFILE_KEY_REF_MISMATCH"
  /** Pin key ref is a full SHA but commit digest differs. */
  | "LOCKFILE_COMMIT_SHA_MISMATCH"
  /** Present-but-empty hostname/ref/commit. */
  | "LOCKFILE_EMPTY_FIELD"
  /** Field carries a zero/garbage value (digest, non-positive ID, ...). */
  | "LOCKFILE_INVALID_FIELD_VALUE"
  /** Cycle in the action uses graph. */
  | "LOCKFILE_USES_CYCLE"
  /** Action metadata (action.yml) input exceeds MAX_ACTION_META_SIZE (action_meta.go MaxActionMetaSize). */
  | "LOCKFILE_ACTION_META_TOO_LARGE"
  /** Two casings of the same pin key with differing metadata. */
  | "LOCKFILE_DUPLICATE_CANONICAL";

/**
 * A failure to parse a lockfile. Line and column, when non-zero, are the
 * 1-indexed position within the lockfile text.
 */
export class LockfileParseError extends Error {
  readonly code: LockfileErrorCode;
  readonly line: number;
  readonly column: number;

  constructor(code: LockfileErrorCode, msg: string, opts?: { line?: number; column?: number; cause?: unknown }) {
    let fullMsg = msg;
    if (opts?.line && opts.line > 0 && opts?.column && opts.column > 0) {
      fullMsg = `line ${opts.line}, column ${opts.column}: ${msg}`;
    } else if (opts?.line && opts.line > 0) {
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
 * The composite-action recursion cap tripped during resolveLockfile.
 * Thrown ONLY in the default `onMaxDepthExceeded: "error"` policy; the
 * "finding" policy downgrades it to warning findings + one emitWarning.
 * Not part of LockfileErrorCode: resolution failures are not parse failures;
 * the constant mirrors MAX_DEPTH_EXCEEDED_WARNING_CODE for consistency.
 */
export const MAX_DEPTH_EXCEEDED_ERROR_CODE = "GH_ACTION_LOCK_MAX_DEPTH_EXCEEDED";

/**
 * resolveLockfile failed because the composite-action DAG exceeded
 * opts.maxDepth. Carries the cap and the frontier pins (sorted, deduplicated)
 * so consumers can name exactly what went unexpanded.
 */
export class MaxDepthExceededError extends Error {
  /** Fixed string constant: GH_ACTION_LOCK_MAX_DEPTH_EXCEEDED. */
  readonly code = MAX_DEPTH_EXCEEDED_ERROR_CODE;
  /** The depth cap that was exceeded (opts.maxDepth, default 10). */
  readonly maxDepth: number;
  /** Pin keys queued for expansion when the cap tripped (sorted, unique). */
  readonly frontierPins: readonly string[];
  constructor(maxDepth: number, frontierPins: readonly string[], message?: string) {
    super(
      message ??
        `composite action recursion exceeded max depth ${maxDepth} (unexpanded: ${frontierPins.join(
          ", ",
        )}); raise opts.maxDepth if the DAG is legitimately deeper, or audit the chain for cycle-like structure`,
    );
    this.maxDepth = maxDepth;
    this.frontierPins = frontierPins;
    this.name = "MaxDepthExceededError";
  }
}

/** Type guard for the resolveLockfile depth-cap error. */
export function isMaxDepthExceededError(e: unknown): e is MaxDepthExceededError {
  return e instanceof MaxDepthExceededError;
}

/**
 * A failure to serialize or otherwise WRITE lockfile-shaped values (invalid
 * digests, control characters, oversized metadata) — thrown by serialize()
 * and the generator. Shares the parse error's shape (code, line, column) so
 * consumers can guard with isLockfileError-style checks, but splits the
 * class so retry/UX logic can distinguish reader vs writer failures.
 */
export class LockfileSerializeError extends LockfileParseError {
  constructor(code: LockfileErrorCode, msg: string, opts?: { line?: number; column?: number; cause?: unknown }) {
    super(code, msg, opts);
    this.name = "LockfileSerializeError";
  }
}

/** Type guard for the writer-side error class. */
export function isLockfileSerializeError(e: unknown): e is LockfileSerializeError {
  return e instanceof LockfileSerializeError;
}

/** Type guard for the parse error class (covers the serialize subclass too). */
export function isLockfileParseError(e: unknown): e is LockfileParseError {
  return e instanceof LockfileParseError;
}

/** Type guard for any lockfile-domain error (parse or serialize). */
export function isLockfileError(e: unknown): e is LockfileParseError {
  return e instanceof LockfileParseError;
}
