// Plugin `exec`: run one non-interactive command on this machine for the node owner and stream its output back. It is
// `hx @node run` for nodes that cannot serve Tailscale SSH (the macOS Tailscale app, Windows): the caller is who
// tailscaled says it is, as with Tailscale SSH, and no SSH key is involved.
//
// Trust: `access: "secret"`, so the host checks the caller with a fresh whois on every call (the node owner only,
// never a tagged node or an `allowedLogins` entry). It runs as the host's own account, like a login over SSH: the
// account's shell runs the command with `-c` in its home directory. Every call is written to syslog as `hx-exec` (and
// to the host's audit file) before the command starts; nothing runs when that record cannot be written.
//
// The answer is server-sent events: `start` {user, shell}, then `stdout` / `stderr` {data: base64} in the order they
// arrived, then `exit` {status, code, signal, timedOut}; `error` {error} when the command could not start. No
// terminal, no stdin (the command reads end of file). A dropped connection or the time limit ends the command's whole
// process group (TERM, then KILL).
import { defineModule, type AuditRow, type ProcedureContext } from "@hx-exec/sdk";
import { realExecDeps } from "./io.ts";

export interface ExecExit { code: number | null; signal: string | null }

export interface ExecChild {
  stdout: AsyncIterable<Uint8Array>;
  stderr: AsyncIterable<Uint8Array>;
  exited: Promise<ExecExit>;
  /** Signal the command's whole process group. */
  kill(signal: "SIGTERM" | "SIGKILL"): void;
}

export interface ExecAccount { user: string; shell: string; home: string }

export interface ExecDeps {
  account(): ExecAccount;
  /** Start `command` with `account.shell -c` in its home directory, stdin at end of file. Throws when it cannot start. */
  spawn(command: string, account: ExecAccount): Promise<ExecChild>;
  /** Write one record to syslog (`hx-exec`); throws when it could not. */
  syslog(record: Record<string, unknown>): Promise<void>;
  now(): number;
  session(): string;
  /** Call `fn` every `ms` until the returned stop is called. */
  every(ms: number, fn: () => void): () => void;
  /** Call `fn` once after `ms` unless the returned cancel is called first. */
  after(ms: number, fn: () => void): () => void;
}

export interface ExecSettings {
  /** The longest a command may run, in seconds; a call may ask for less. */
  maxSeconds: number;
}

export const DEFAULT_EXEC_SETTINGS: Readonly<ExecSettings> = Object.freeze({ maxSeconds: 3600 });
const MAX_SECONDS = 86_400;
const KILL_GRACE_MS = 5_000;
const PING_MS = 15_000;
/** Longest command recorded in an audit line. */
const AUDIT_COMMAND = 400;

/** Validate host-supplied settings (`{"settings": {"exec": {...}}}`), filling in defaults. */
export function execSettings(value: unknown): ExecSettings {
  if (value === undefined) return { ...DEFAULT_EXEC_SETTINGS };
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected an object with maxSeconds");
  const input = value as Record<string, unknown>;
  const unknownKey = Object.keys(input).find(key => key !== "maxSeconds");
  if (unknownKey !== undefined) throw new Error(`unknown key "${unknownKey}" (expected maxSeconds)`);
  const settings = execSettings(undefined);
  if (input.maxSeconds !== undefined) {
    const max = input.maxSeconds;
    if (typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > MAX_SECONDS) throw new Error(`maxSeconds must be an integer from 1 to ${MAX_SECONDS}`);
    settings.maxSeconds = max;
  }
  return settings;
}

/** POSIX shell quoting, so the shell sees exactly the argv the caller sent. */
export const shellQuote = (s: string) => /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;

const SIGNALS: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGSEGV: 11, SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15 };
/** The status a shell would report: the exit code, or 128 + the signal number. */
export const exitStatus = ({ code, signal }: ExecExit) => code ?? 128 + (signal ? SIGNALS[signal] ?? 0 : 0);

/** A short, printable command for audit lines (the host's audit file takes printable ASCII only). */
const auditCommand = (command: string) => {
  const printable = command.replace(/[^\x20-\x7e]/g, "?");
  return printable.length > AUDIT_COMMAND ? printable.slice(0, AUDIT_COMMAND - 3) + "..." : printable;
};

const TEXT = { type: "string" } as const;
const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const fail = (status: number, error: string) => Response.json({ error }, { status });

export const execEventSchema = {
  type: "object",
  description: "One event: start {user, shell}; stdout or stderr {data: base64}; exit {status, code, signal, timedOut}",
  properties: {
    user: TEXT, shell: TEXT, data: { ...TEXT, description: "Output bytes, base64" },
    status: { type: "integer", description: "Exit status as a shell reports it: the code, or 128 + the signal number" },
    code: { type: ["integer", "null"] }, signal: { type: ["string", "null"] }, timedOut: { type: "boolean" },
  },
} as const;

export function execPlugin(deps: ExecDeps, settings?: unknown) {
  const config = execSettings(settings);

  async function run(ctx: ProcedureContext): Promise<Response> {
    const procedure = "exec.run";
    const refuse = async (status: number, reason: string) => {
      await ctx.audit?.({ procedure, caller: ctx.caller ?? null, peer: ctx.peer, outcome: "refused", reason }).catch(() => {});
      return fail(status, reason);
    };
    if (!ctx.caller) return refuse(403, "exec needs an hx host that checks the owner with a fresh whois on every call");
    if (!ctx.audit) return fail(503, "This host has no audit sink; nothing was run");
    const body = await ctx.request.json() as { argv: string[]; timeoutSeconds?: number; confirm?: boolean };
    if (body.confirm !== true) return refuse(409, "Expected confirm: true");
    const timeoutSeconds = Math.min(body.timeoutSeconds ?? config.maxSeconds, config.maxSeconds);
    const account = deps.account();
    const command = body.argv.map(shellQuote).join(" ");
    const session = deps.session();
    const who = { caller: ctx.caller, client: ctx.client?.node ?? null, peer: ctx.peer };
    const row = { procedure, session, ...who, user: account.user } satisfies AuditRow;
    try {
      await deps.syslog({ procedure, event: "start", session, ...who, user: account.user, command, timeoutSeconds });
      await ctx.audit({ ...row, outcome: "started", command: auditCommand(command) });
    } catch {
      return fail(503, "Could not write the exec audit record; nothing was run");
    }
    const started = deps.now();
    let child: ExecChild;
    try {
      child = await deps.spawn(command, account);
    } catch (error) {
      const reason = auditCommand(error instanceof Error ? error.message : String(error));
      await deps.syslog({ procedure, event: "end", session, outcome: "not started", reason }).catch(() => {});
      await ctx.audit({ ...row, outcome: "failed", reason }).catch(() => {});
      return fail(500, `Could not start the command: ${reason}`);
    }
    return stream(ctx, child, account, timeoutSeconds, async (exit, how) => {
      const end = { status: exitStatus(exit), signal: exit.signal, timedOut: how === "timeout", disconnected: how === "disconnected",
        durationMs: Math.max(0, deps.now() - started) };
      await deps.syslog({ procedure, event: "end", session, ...end }).catch(() => {});
      await ctx.audit!({ ...row, outcome: "finished", ...end }).catch(() => {});
    });
  }

  function stream(ctx: ProcedureContext, child: ExecChild, account: ExecAccount, timeoutSeconds: number,
    finished: (exit: ExecExit, how: "exited" | "timeout" | "disconnected") => Promise<void>): Response {
    const encoder = new TextEncoder();
    let how: "exited" | "timeout" | "disconnected" = "exited";
    let closed = false;
    let cancelKill = () => {};
    const stop = (reason: typeof how) => {
      // Until the stream ends: a background child may hold the output open after the command itself exited.
      if (how !== "exited" || closed) return;
      how = reason;
      child.kill("SIGTERM");
      cancelKill = deps.after(KILL_GRACE_MS, () => child.kill("SIGKILL"));
    };
    const cancelTimeout = deps.after(timeoutSeconds * 1000, () => stop("timeout"));
    const disconnected = () => stop("disconnected");
    ctx.request.signal.addEventListener("abort", disconnected, { once: true });
    let stopPing = () => {};
    // A slow reader holds the command's output back (the pipes fill and the command waits), never host memory.
    let waiting: (() => void)[] = [];
    const drained = () => { const ready = waiting; waiting = []; for (const resume of ready) resume(); };
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (text: string) => { if (!closed) { try { controller.enqueue(encoder.encode(text)); } catch { closed = true; } } };
        const room = () => closed || (controller.desiredSize ?? 1) > 0 ? undefined : new Promise<void>(resume => waiting.push(resume));
        stopPing = deps.every(PING_MS, () => send(": ping\n\n"));
        send(event("start", { user: account.user, shell: account.shell }));
        const pump = async (name: "stdout" | "stderr", chunks: AsyncIterable<Uint8Array>) => {
          try {
            for await (const chunk of chunks) {
              send(event(name, { data: Buffer.from(chunk).toString("base64") }));
              await room();
            }
          } catch { /* the exit event says how it ended */ }
        };
        void (async () => {
          const [exit] = await Promise.all([child.exited, pump("stdout", child.stdout), pump("stderr", child.stderr)]);
          cancelTimeout();
          cancelKill();
          stopPing();
          ctx.request.signal.removeEventListener("abort", disconnected);
          send(event("exit", { status: exitStatus(exit), code: exit.code, signal: exit.signal, timedOut: how === "timeout" }));
          await finished(exit, how);
          if (!closed) { closed = true; try { controller.close(); } catch { /* already gone */ } }
        })();
      },
      pull: drained,
      cancel() { stop("disconnected"); closed = true; drained(); },
    }, { highWaterMark: 16 });
    return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" } });
  }

  return defineModule("exec", [{
    action: "run",
    summary: "Run one command as this host's account and stream its output; node owner only, audited to syslog as hx-exec",
    method: "POST",
    path: "/exec",
    hx: { readOnly: false, scope: "actions", access: "secret", confirm: true },
    // The command decides how long it is quiet; its own time limit ends it.
    timeoutSeconds: 0,
    maxBodyBytes: 256 * 1024,
    stream: true,
    body: { type: "object", required: ["confirm", "argv"], additionalProperties: false, properties: {
      confirm: { type: "boolean", description: "Must be true" },
      argv: { type: "array", minItems: 1, maxItems: 4096, items: TEXT, description: "The command and its arguments, run by the account's shell exactly as given" },
      timeoutSeconds: { type: "integer", minimum: 1, maximum: MAX_SECONDS, description: "End the command after this many seconds (at most the host's settings.exec.maxSeconds)" },
    } },
    response: execEventSchema,
    handler: run,
  }]);
}

/** Loading this file by path (`{"modules": [".../exec/index.ts"]}`) serves the plugin on the real machine. */
export const procedures = execPlugin(realExecDeps());
