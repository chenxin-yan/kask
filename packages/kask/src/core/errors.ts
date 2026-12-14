export type KaskErrorCode =
  | "INVALID_REF"
  | "AMBIGUOUS_REF"
  | "NOT_FOUND"
  | "SPEC_INVALID"
  | "SECURITY_VIOLATION"
  | "TRUST_DENIED"
  | "OWNERSHIP_CONFLICT"
  | "COLLISION"
  | "FROZEN_LOCKFILE"
  | "DIGEST_MISMATCH"
  | "LOCK_TIMEOUT"
  | "FETCH_FAILED"
  | "BOUNDARY_VIOLATION"
  | "INVALID_ARGS"
  | "INVALID_SCHEMA"
  | "SELF_UPDATE_FAILED";

export class KaskError extends Error {
  readonly code: KaskErrorCode;
  readonly details?: Record<string, unknown>;
  readonly exitCode: number;

  constructor(
    code: KaskErrorCode,
    message: string,
    options?: { details?: Record<string, unknown>; exitCode?: number; cause?: unknown },
  ) {
    super(message, options?.cause ? { cause: options.cause } : undefined);

    this.name = "KaskError";
    this.code = code;

    if (options?.details !== undefined) {
      this.details = options.details;
    }

    this.exitCode = options?.exitCode ?? 1;
  }
}

export function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw signal.reason ?? new Error("Operation aborted.");
  }
}
