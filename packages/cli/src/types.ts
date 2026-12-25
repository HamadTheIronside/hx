// Shared types. `Deps` is the single seam between the CLI logic and the outside
// world (processes, network, terminal, clock); tests inject an in-process fake.

export type Schema = Record<string, any>;

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface SpawnOpts {
  stdin?: "inherit" | "ignore";
  signal?: AbortSignal;
  /** Feed this file to the child's stdin (takes precedence over `stdin`). */
  stdinFile?: string;
  /** When omitted the child's stdout is inherited. */
  onStdout?: (chunk: string) => void;
  /** When omitted the child's stderr is inherited. */
  onStderr?: (chunk: string) => void;
  /** When set, receive the exact bytes instead of decoded text. */
  onStdoutBytes?: (chunk: Uint8Array) => void;
  onStderrBytes?: (chunk: Uint8Array) => void;
}

export interface Peer {
  /** Display name and `@selector` (Tailscale HostName). */
  name: string;
  /** Tailscale stable node ID, not the rotating node key. */
  stableId?: string;
  /** MagicDNS name without the trailing dot ("" when unknown). */
  dns: string;
  ips: string[];
  online: boolean;
  self: boolean;
  os?: string;
  /** Tailscale ACL tags (`tag:server`); absent on user-owned devices. */
  tags?: string[];
  /** true: the node serves Tailscale SSH (advertises host keys). false: its status says it does not (the macOS app cannot),
   * so `hx run` goes through its hx host. Absent: the status source does not say (no host keys reported for any node). */
  tailscaleSsh?: boolean;
}

export interface Deps {
  env: Record<string, string | undefined>;
  platform: string; // process.platform
  arch: string; // process.arch
  homedir: string;
  /** A client config every account on this device shares; only its `commands` and `prefer` are read. */
  sharedConfig?: string;
  execPath: string; // the running ELF (Bun for bundled builds)
  bundlePath?: string;
  launcher?: string;
  runtimeVersion?: string;
  version: string;
  isRoot: boolean;
  tty: { stdin: boolean; stdout: boolean; stderr: boolean };
  /** Terminal width of stdout when it is a TTY. */
  columns?: number;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Captured execution. Never throws; code 127 when the program does not exist. */
  exec: (argv: string[], opts?: { stdin?: string; env?: Record<string, string>; signal?: AbortSignal }) => Promise<ExecResult>;
  /** Streaming execution; resolves with the exit code (127 when not found). */
  spawn: (argv: string[], opts?: SpawnOpts) => Promise<number>;
  /** Fire-and-forget child that outlives this process. */
  spawnDetached: (argv: string[]) => void;
  /** Dedicated stdio for MCP. Each write resolves once its bytes are flushed. */
  mcpStdio?: { read: () => AsyncIterable<Uint8Array>; write: (line: string) => Promise<void> };
  out: (s: string) => void;
  /** Raw bytes to stdout, for answers that are not text. */
  outBytes: (bytes: Uint8Array) => void;
  /** Ensure a destructive command's preview has reached stdout before it applies. */
  flushOutput?: () => Promise<void>;
  err: (s: string) => void;
  prompt: (question: string) => Promise<boolean>;
  /** Read a hidden terminal line or bounded raw stdin; never echo it. */
  readSecret?: () => Promise<string>;
  /** Free-text question on the terminal; resolves with the typed line (rejects at end of input). */
  ask: (question: string) => Promise<string>;
  /** OS hostname (fallback for the device-name suggestion). */
  hostname: () => string;
  openUrl: (url: string) => Promise<void>;
  now: () => number;
  signal: AbortSignal;
  /** Base URL of the hx host on a peer. */
  hostUrl: (peer: Peer) => string;
  probeTimeoutMs: number;
  timeoutSignal: (ms: number) => AbortSignal;
  /** File transfers: a signal that aborts after `ms` without `touch()`. Default: a real timer. */
  idleSignal?: (ms: number) => { signal: AbortSignal; touch: () => void; stop: () => void };
  /** File transfers: wait between attempts and status polls. Default: a real timer. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** All of stdin as text, refusing more than `max` bytes; for a field given as `-`. */
  readStdin?: (max: number) => Promise<string>;
  /** Whether stdin, when it is not a terminal, holds input (a non-empty file, or a pipe with data or no end yet
   * after a short wait reads as empty). It may consume what it reads: callers that ask refuse to run on true. */
  stdinHasInput?: () => Promise<boolean>;
}

export interface WellKnown {
  node: string;
  version: string;
  contractHash: string;
  openapi: string;
  /** Light hosts: every plugin served, where it comes from and its share of the document (`pluginHash`). */
  modules?: { name: string; origin: "builtin" | "plugin" | "module"; hash: string }[];
  /** Light hosts: the official plugins compiled into the host, their versions and whether they are enabled. */
  plugins?: { name: string; version: string; access: string; enabled: boolean }[];
}

/** The OpenAPI documents a fleet build embeds (scripts/build.ts); the public build embeds none. */
export type EmbeddedDocuments = Record<"full" | "tailnet" | "light" | "lightWithApply" | "lightWithSecrets" | "lightWithInfra"
  | "lightWithSecretsAndInfra" | "lightWithPower" | "lightWithCompute", OpenApiDoc>;

export interface OpenApiDoc {
  openapi: string;
  info?: Record<string, unknown>;
  paths: Record<string, Record<string, any>>;
  components?: Record<string, any>;
}

export type NodeStatus = "ok" | "offline" | "no-host" | "error";

export interface NodeInfo {
  peer: Peer;
  status: NodeStatus;
  error?: string;
  host?: WellKnown;
  doc?: OpenApiDoc;
  /** Absent for embedded documents. Remote documents need cached operations even when only extensions differ (false). */
  contractMismatch?: boolean;
  baseUrl?: string;
}

export interface Flag {
  /** kebab-case flag name, without dashes. */
  name: string;
  /** Property / parameter name on the wire. */
  prop: string;
  in: "path" | "query" | "body" | "local";
  schema: Schema;
  required: boolean;
  description: string;
  /** `x-hx-stdin`: the value `-` means "read it from stdin". */
  stdin?: true;
  /** `x-hx-uuid`: the client makes one when the flag is absent, so a repeat can name the same thing. */
  uuid?: true;
  /** `x-hx-filename` on an upload's query: the client fills in the name of `--file`. */
  filename?: true;
  /** `x-hx-upload-over`: a longer value is sent as a file through the plugin's upload `action` instead. */
  uploadOver?: { bytes: number; action: string; name: string };
  /** A write-only body field (`writeOnly: true`): read from a hidden prompt or stdin, never a command-line option. */
  secret?: true;
}

export interface Operation {
  id: string;
  module: string;
  action: string;
  method: string; // upper-case
  path: string;
  summary: string;
  description?: string;
  readOnly: boolean;
  scope: string;
  confirm: boolean;
  stream: boolean;
  flags: Flag[];
  /** Set when the JSON body is not an object; supplied with --body '<json>'. */
  rawBody?: { required: boolean; schema: Schema };
  hasBody: boolean;
  /** JSON Schema of the success response body, or of each event of a stream (`$ref`s resolved); drives the human output. */
  response?: Schema;
  /** Images declared by the success response, if any. */
  responseImages?: string[];
  /** Sends the file in `--file` as the request body. `managed`: the query parameters the client fills in. */
  upload?: { status?: string; maxBytes?: number; managed: string[] };
  /** Writes the response to a new file (`--out`). */
  download?: true;
  /** `secret`: one host at a time, a fresh whois per call on the host; MCP leaves its writes out unless allowed. */
  access?: "secret";
}
