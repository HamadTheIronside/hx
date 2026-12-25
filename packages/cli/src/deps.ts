// Real-world implementation of Deps (the only file that touches processes, tty and the network directly).
import { fstatSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { homedir, hostname } from "node:os";
import { addAbortSignal } from "node:stream";
import type { Deps, ExecResult, Peer, SpawnOpts } from "./types.ts";
import { BUNDLED, VERSION } from "./version.ts";
import { MAX_SECRET_BYTES } from "./secret-limit.ts";

async function readStdin(signal: AbortSignal, max: number): Promise<string> {
  signal.throwIfAborted();
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of addAbortSignal(signal, process.stdin)) {
    const bytes = Buffer.from(chunk);
    total += bytes.length;
    if (total > max) throw new Error("stdin is larger than this field accepts");
    chunks.push(bytes);
  }
  try { return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)); }
  catch { throw new Error("stdin is not UTF-8 text"); }
}

async function readSecret(signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of addAbortSignal(signal, process.stdin)) {
      const bytes = Buffer.from(chunk);
      total += bytes.length;
      if (total > MAX_SECRET_BYTES) throw new Error("Secret exceeds input limit");
      chunks.push(bytes);
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  }
  if (!process.stderr.isTTY) throw new Error("A hidden prompt needs a terminal");
  const stty = (args: string[]) => Bun.spawnSync(["stty", ...args], { stdin: "inherit", stdout: "pipe", stderr: "ignore" });
  const saved = stty(["-g"]);
  if (!saved.success || !stty(["-echo"]).success) throw new Error("Could not disable terminal echo");
  const rl = createInterface({ input: process.stdin, terminal: false });
  try {
    process.stderr.write("Secret value (hidden): ");
    return await Promise.race([rl.question("", { signal }), new Promise<never>((_, reject) => rl.once("close", () => reject(new Error("No secret input"))))]);
  } finally {
    rl.close();
    stty([saved.stdout.toString().trim()]);
    process.stderr.write("\n");
  }
}

/** How long a pipe on stdin may stay silent before it counts as empty. */
const STDIN_PEEK_MS = 100;

async function stdinHasInput(): Promise<boolean> {
  if (process.stdin.isTTY) return false;
  let st;
  try { st = fstatSync(0); } catch { return false; }
  if (st.isFile()) return st.size > 0;
  if (!st.isFIFO() && !st.isSocket()) return false;
  return new Promise<boolean>((resolve) => {
    const done = (input: boolean) => {
      clearTimeout(timer);
      process.stdin.off("data", onData).off("end", onEnd).off("error", onEnd);
      process.stdin.pause();
      resolve(input);
    };
    const onData = (chunk: Buffer | string) => done(chunk.length > 0);
    const onEnd = () => done(false);
    const timer = setTimeout(() => done(false), STDIN_PEEK_MS);
    process.stdin.on("data", onData).once("end", onEnd).once("error", onEnd);
  });
}

const NOT_FOUND = 127;

async function pump(stream: ReadableStream<Uint8Array> | undefined, on?: (s: string) => void, raw?: (bytes: Uint8Array) => void): Promise<void> {
  if (!stream || (!on && !raw)) return;
  if (raw) { for await (const chunk of stream) raw(chunk); return; }
  const dec = new TextDecoder();
  for await (const chunk of stream) on!(dec.decode(chunk, { stream: true }));
  const tail = dec.decode();
  if (tail) on!(tail);
}

function spawnSafe<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined; // ENOENT and friends
  }
}

/** Node probe deadline; remote/proxied clients may raise it via HX_PROBE_TIMEOUT_MS. */
export function probeTimeoutMs(env: Record<string, string | undefined>): number {
  const ms = Number(env.HX_PROBE_TIMEOUT_MS);
  return Number.isFinite(ms) && ms > 0 ? ms : 800;
}

export function realDeps(signal: AbortSignal): Deps {
  const env = process.env as Record<string, string | undefined>;
  const port = Number(env.HX_PORT) || 7710;
  return {
    env,
    platform: process.platform,
    arch: process.arch,
    homedir: homedir(),
    sharedConfig: "/etc/hx/config.json",
    execPath: process.execPath,
    ...(BUNDLED ? { bundlePath: process.argv[1], launcher: env.HX_LAUNCHER, runtimeVersion: Bun.version } : {}),
    version: VERSION,
    isRoot: process.getuid?.() === 0,
    tty: { stdin: !!process.stdin.isTTY, stdout: !!process.stdout.isTTY, stderr: !!process.stderr.isTTY },
    stdinHasInput,
    columns: process.stdout.columns,
    fetch: (url, init) => fetch(url, init),
    async exec(argv, opts): Promise<ExecResult> {
      const p = spawnSafe(() => Bun.spawn(argv, { stdin: opts?.stdin !== undefined ? new TextEncoder().encode(opts.stdin) : "ignore", stdout: "pipe", stderr: "pipe", env: opts?.env, signal: opts?.signal }));
      if (!p) return { code: NOT_FOUND, stdout: "", stderr: `${argv[0]}: command not found` };
      let stdout = "";
      let stderr = "";
      await Promise.all([pump(p.stdout as ReadableStream<Uint8Array>, (s) => (stdout += s)), pump(p.stderr as ReadableStream<Uint8Array>, (s) => (stderr += s))]);
      return { code: await p.exited, stdout, stderr };
    },
    async spawn(argv, opts: SpawnOpts = {}) {
      const p = spawnSafe(() =>
        Bun.spawn(argv, {
          stdin: opts.stdinFile ? Bun.file(opts.stdinFile) : opts.stdin === "ignore" ? "ignore" : "inherit",
          stdout: opts.onStdout || opts.onStdoutBytes ? "pipe" : "inherit",
          stderr: opts.onStderr || opts.onStderrBytes ? "pipe" : "inherit",
          signal: opts.signal ?? signal,
        }),
      );
      if (!p) return NOT_FOUND;
      await Promise.all([
        pump(p.stdout as ReadableStream<Uint8Array> | undefined, opts.onStdout, opts.onStdoutBytes),
        pump(p.stderr as ReadableStream<Uint8Array> | undefined, opts.onStderr, opts.onStderrBytes),
      ]);
      return p.exited;
    },
    spawnDetached(argv) {
      const p = spawnSafe(() => Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }));
      p?.unref();
    },
    mcpStdio: {
      async *read() {
        if (signal.aborted) return;
        try {
          yield* addAbortSignal(signal, process.stdin);
        } catch (e) {
          if (!signal.aborted) throw e;
        }
      },
      write: (line) => new Promise((resolve, reject) => {
        process.stdout.write(line, (error) => error ? reject(error) : resolve());
      }),
    },
    out: (s) => void process.stdout.write(s),
    outBytes: (bytes) => void process.stdout.write(bytes),
    flushOutput: () => new Promise((resolve, reject) => process.stdout.write("", (error) => error ? reject(error) : resolve())),
    err: (s) => void process.stderr.write(s),
    readSecret: () => readSecret(signal),
    readStdin: (max) => readStdin(signal, max),
    async prompt(q) {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        return /^y(es)?$/i.test((await rl.question(q)).trim());
      } finally {
        rl.close();
      }
    },
    async ask(q) {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        const eof = new Promise<never>((_, reject) => rl.once("close", () => reject(new Error("no input (end of file)"))));
        return await Promise.race([rl.question(q), eof]);
      } finally {
        rl.close();
      }
    },
    hostname: () => hostname(),
    async openUrl(url) {
      const opener = process.platform === "darwin" ? "open" : "xdg-open";
      const p = spawnSafe(() => Bun.spawn([opener, url], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }));
      if (!p || (await p.exited) !== 0) throw new Error(`${opener} failed`);
    },
    now: () => Date.now(),
    signal,
    hostUrl: (peer: Peer) => `http://${peer.ips.find((i) => !i.includes(":")) ?? peer.dns}:${port}`,
    probeTimeoutMs: probeTimeoutMs(env),
    timeoutSignal: (ms) => AbortSignal.timeout(ms),
  };
}
