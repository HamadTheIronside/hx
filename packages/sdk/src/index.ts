/** Plain JSON Schema, including optional display hints. */
export type Schema = Record<string, unknown>;

export interface HxExtension {
  /** The call changes nothing, whatever the method. */
  readOnly: boolean;
  /** `read`, `actions`, ... (informational on the light host: the caller's `read`/`write` ceiling and `readOnly` decide). */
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

/** Who is calling, as tailscaled identified the connection. */
export interface Client {
  /** The caller's Tailscale login; absent for a tagged node, which has no user. */
  login?: string;
  /** The caller's machine name on the tailnet. */
  node: string;
}

export interface ProcedureContext {
  /** Available only to configured operator-only procedures on the operator node. */
  runOperator?: <T>(work: (operator: OperatorContext) => Promise<T>) => Promise<T>;
  url: URL;
  request: Request;
  node: string;
  peer: string;
  /** Set by the host for every admitted caller. */
  client?: Client;
  /** The owner login the host verified with a fresh whois for this call; set only for `access: "secret"` procedures. */
  caller?: string;
  /** The host's durable audit sink; resolves once the row is recorded, rejects when it could not be. */
  audit?: (row: AuditRow) => Promise<void>;
  otherWrites: () => number;
  /** Set by the host for the `jobs` plugin's procedures. */
  pluginJobs?: PluginJobs;
}

export interface Procedure {
  /** Runs as the configured operator account through `ctx.runOperator`; the host admits only its owner, checked fresh on every call. */
  operatorOnly?: boolean;
  /** Seconds the connection may sit idle while this procedure runs; 0 means no limit. Default: the host's (45). */
  timeoutSeconds?: number;
  /** Largest request body this procedure accepts; `"none"`: no limit. Default: the host's (32 KiB). */
  maxBodyBytes?: number | "none";
  /**
   * The request body is a file's raw bytes, which the client streams from `--file` (POST, no `body`). The handler
   * reads `request.body`. With `status`, the upload resumes: see {@link UploadProgress}. `status` names a read-only
   * GET action of the same plugin that takes `id`. The upload then declares the `id`, `offset` and `size` query
   * parameters (and `sha256` to receive the file's hash); the client fills them in. A request carries the bytes
   * from `offset`, and may end early.
   */
  upload?: { status?: string };
  /** The answer is a file's raw bytes (GET): return {@link fileResponse}. The client writes it to `--out`. */
  download?: boolean;
  module: string;
  action: string;
  summary: string;
  method: "GET" | "POST";
  query?: Record<string, Schema>;
  requiredQuery?: string[];
  body?: Schema;
  stream?: boolean;
  /** An image the handler may return as a `Response` instead of JSON: the CLI passes its bytes to stdout or `--out`, MCP returns image content. */
  responseImage?: "image/jpeg" | "image/png";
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
  client?: Client;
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
  maxBodyBytes?: number | "none";
}

/**
 * Background work a plugin file exports as `start`. The host calls it when it starts (not for `--check-config`) and
 * aborts `signal` on shutdown; it waits for a returned promise before it exits. A rejection is logged, not fatal.
 */
export type PluginStart = (signal: AbortSignal) => void | Promise<void>;

/**
 * A scheduled job. Export a list of them as `jobs` from a plugin file. The host runs each on its schedule while it
 * is running, never two runs of one job at once; a rejected run is logged and not retried. The official `jobs`
 * plugin lists them and can run one now.
 */
export interface PluginJob {
  /** Unique on the host: letters, digits, `_` and `-`. */
  name: string;
  /** One line. */
  summary: string;
  /** Five-field cron expression (minute hour day month weekday) in the host's local time; numbers only. */
  schedule: string;
  /** `signal` aborts when the host stops. */
  run(signal: AbortSignal): void | Promise<void>;
}

/** A plugin job as the host tracks it, in memory since it started. */
export interface PluginJobState {
  name: string;
  summary: string;
  schedule: string;
  running: boolean;
  nextRunAt: number | null;
  /** When the current or last run started. */
  lastRunAt: number | null;
  durationMs: number | null;
  /** Null before the first run ends and while one is running. */
  result: "ok" | "failed" | null;
}

/** The host's plugin jobs, as the `jobs` plugin sees them. */
export interface PluginJobs {
  list(): PluginJobState[];
  /** Start a run without waiting for it; false when the job is already running or cannot start. */
  run(name: string): boolean;
}

/** Give every procedure the same plugin name (the `module` field). The host validates the combined registry. */
export function defineModule<M extends string, P extends Omit<Procedure, "module">>(plugin: M, procedures: P[]) {
  return procedures.map(procedure => ({ ...procedure, module: plugin }));
}

/** What `hx <name> ...` gives your command. */
export interface CommandContext {
  /** Everything typed after `hx`, unchanged. */
  argv: string[];
  /** The words after the command name, without hx's own options (`--json`, `--yes`, ...). */
  args: string[];
  /** The selector without its `@`, for `hx @<node> <name>`. */
  node?: string;
  json: boolean;
  yes: boolean;
  signal: AbortSignal;
  out(text: string): void;
  err(text: string): void;
}

/**
 * A command of your own for the hx client. Export a list of them as `commands` from a local file and name each one
 * in the client config: `"commands": {"<name>": "./file.ts"}`. It runs in the client, with your privileges.
 */
export interface Command {
  /** Lowercase letters, digits and hyphens. hx's built-in commands keep their names. */
  name: string;
  summary: string;
  /** What `--help` prints. Without it, `--help` reaches your command in `argv`. */
  usage?: string;
  /** Also answer `hx @<node> <name>`. Without it, a selector always means a plugin on that node. */
  nodes?: boolean;
  /** The exit code; nothing means 0. */
  run(ctx: CommandContext): number | void | Promise<number | void>;
}

export const defineCommands = (commands: Command[]): Command[] => commands;

export * from "./errors.ts";
export * from "./schema.ts";
export * from "./transfer.ts";
export * from "./request.ts";
export * from "./args.ts";
export * from "./contract.ts";
export * from "./sleep.ts";
export * from "./tailnet.ts";
export * from "./testing.ts";
