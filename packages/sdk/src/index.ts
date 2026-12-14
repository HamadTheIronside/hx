/** Plain JSON Schema, including optional display hints. */
export type Schema = Record<string, unknown>;

export interface HxExtension {
  /** The call changes nothing, whatever the method. */
  readOnly: boolean;
  /** `read`, `actions`, ... (informational on the light host: every accepted caller is the owner). */
  scope: string;
  confirm?: boolean;
  confirmToken?: string;
  /**
   * `secret`: the call handles secrets. The host re-checks the caller on every call (fresh whois, no cache),
   * refuses tagged nodes and anyone but the node owner, and passes the verified login as `caller`. Clients never
   * fan it out to several hosts, and MCP leaves its writes out unless explicitly allowed.
   */
  access?: "secret";
}

/** One audit record. Values are names, outcomes and ids: never a secret, a request body or an upstream error. */
export type AuditRow = Readonly<Record<string, string | number | boolean | null>>;

/** Operator identity and cancellation stay under host control. */
export interface OperatorContext {
  home: string;
  now: number;
  signal: AbortSignal;
  exec(argv: string[], options?: { env?: Record<string, string>; signal?: AbortSignal; stdin?: string }): Promise<{ code: number; stdout: string; stderr: string }>;
}

export interface ProcedureContext {
  /** Available only to configured operator-only procedures on the operator node. */
  runOperator?: <T>(work: (operator: OperatorContext) => Promise<T>) => Promise<T>;
  url: URL;
  request: Request;
  node: string;
  peer: string;
  /** The owner login the host verified with a fresh whois for this call; set only for `access: "secret"` procedures. */
  caller?: string;
  /** The host's durable audit sink; resolves once the row is recorded, rejects when it could not be. */
  audit?: (row: AuditRow) => Promise<void>;
  otherWrites: () => number;
}

export interface Procedure {
  /** Runs as the configured operator account through `ctx.runOperator`; the host admits only its owner, checked fresh on every call. */
  operatorOnly?: boolean;
  /** Seconds the connection may sit idle while this procedure runs; 0 means no limit. Default: the host's (45). */
  timeoutSeconds?: number;
  /** Largest request body this procedure accepts. Default: the host's (32 KiB). */
  maxBodyBytes?: number;
  module: string;
  action: string;
  summary: string;
  method: "GET" | "POST";
  query?: Record<string, Schema>;
  requiredQuery?: string[];
  body?: Schema;
  stream?: boolean;
  path: string;
  hx: HxExtension;
  /** JSON Schema of the 200 body, with `x-hx-format` / `x-hx-summary` hints. */
  response: Schema;
  handler: (ctx: ProcedureContext) => Promise<unknown>;
}

export const defineProcedure = <P extends Procedure>(p: P): P => p;

/** Who sent a raw route's request. */
export interface RouteContext {
  node: string;
  /** The peer's Tailscale address, as the gate saw it. */
  peer: string;
}

/**
 * A route that is not an operation: a proxy or an agent another program calls. It answers every method on `prefix`
 * and below it that no procedure serves. It is not advertised in the host's documents, the gate still admits only
 * the owner and `allowedLogins` with the `write` ceiling, and the handler checks anything more itself.
 * Export these as `routes` from a plugin file.
 */
export interface Route {
  /** A path such as `/gpu` or `/internal/fleet-jobs`; it also matches `prefix/...`. */
  prefix: string;
  handler: (request: Request, ctx: RouteContext) => Promise<Response>;
  /** As on {@link Procedure}. */
  timeoutSeconds?: number;
  maxBodyBytes?: number;
}

/**
 * Background work a plugin file exports as `start`. The host calls it when it starts (not for `--check-config`) and
 * aborts `signal` on shutdown; it waits for a returned promise before it exits. A rejection is logged, not fatal.
 */
export type PluginStart = (signal: AbortSignal) => void | Promise<void>;

/** Give every procedure the same plugin name (the `module` field). The host validates the combined registry. */
export function defineModule<M extends string, P extends Omit<Procedure, "module">>(plugin: M, procedures: P[]) {
  return procedures.map(procedure => ({ ...procedure, module: plugin }));
}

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
