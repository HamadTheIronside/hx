// Failures a plugin reports to its caller.

const PROCEDURE_ERROR = Symbol.for("hx.procedureError");

/**
 * A failure the caller should see: the host answers `status` with `{ error: message, hint? }` instead of a 500.
 * Use 4xx for bad input or state the caller can fix, 503 for a dependency that is down. Messages and hints reach the
 * caller verbatim, so keep secrets and internal paths out of them.
 */
export class ProcedureError extends Error {
  readonly status: number;
  readonly hint?: string;
  readonly [PROCEDURE_ERROR] = true;
  constructor(status: number, message: string, options: { hint?: string; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ProcedureError";
    this.status = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
    if (options.hint) this.hint = options.hint;
  }
}

/** Throw a {@link ProcedureError}: `fail(404, "No such unit", "list units with: hx @node svc list")`. */
export function fail(status: number, message: string, hint?: string): never {
  throw new ProcedureError(status, message, hint ? { hint } : {});
}

/** True for a {@link ProcedureError}, also one from another copy of this package (a plugin loaded by path). */
export function isProcedureError(e: unknown): e is ProcedureError {
  return typeof e === "object" && e !== null && (e as Record<symbol, unknown>)[PROCEDURE_ERROR] === true
    && typeof (e as ProcedureError).status === "number" && typeof (e as ProcedureError).message === "string";
}
