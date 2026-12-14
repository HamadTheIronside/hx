// The real machine behind the svc plugin: one systemctl child per call, argv only (no shell), bounded output,
// killed on abort. Self-contained (node: and Bun only), so the plugin loads by file path on any light host.
import type { SvcDeps, SvcRun } from "./index.ts";

/** Most stdout one systemctl call may print (a long list-units); more fails the call. */
export const MAX_STDOUT = 4 * 1024 * 1024;
/** Most stderr kept: enough for systemd's one-line reasons. */
export const MAX_STDERR = 64 * 1024;

async function drain(stream: ReadableStream<Uint8Array>, limit: number, name: string, overflow: (error: Error) => void): Promise<string> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.byteLength;
    if (total > limit) { overflow(new Error(`${name} limit exceeded`)); break; }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Run argv as a plain child process (C locale, no colours or pager); its exit code and bounded output.
 * Rejects when `signal` aborts (the child is killed) or the output is too large. */
export async function spawnCapture(argv: string[], signal: AbortSignal): Promise<SvcRun> {
  signal.throwIfAborted();
  const child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { ...process.env, LC_ALL: "C", SYSTEMD_COLORS: "0", SYSTEMD_PAGER: "" } });
  let failure: unknown;
  const kill = (reason?: unknown) => {
    failure ??= reason;
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  };
  const onAbort = () => kill(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const [stdout, stderr] = await Promise.all([drain(child.stdout, MAX_STDOUT, `${argv[0]} output`, kill), drain(child.stderr, MAX_STDERR, `${argv[0]} error output`, kill)]);
    const code = await child.exited;
    if (failure !== undefined) throw failure;
    signal.throwIfAborted();
    return { code, stdout, stderr };
  } finally {
    signal.removeEventListener("abort", onAbort);
    kill();
  }
}

export interface RealSvcOptions {
  run?: SvcDeps["run"];
  /** A fresh deadline of `ms` for one systemctl call. */
  deadline?: SvcDeps["deadline"];
  now?: () => number;
  uuid?: () => string;
}

export function realSvcDeps(options: RealSvcOptions = {}): SvcDeps {
  return {
    run: options.run ?? spawnCapture,
    deadline: options.deadline ?? ((ms) => AbortSignal.timeout(ms)),
    now: options.now ?? Date.now,
    uuid: options.uuid ?? (() => crypto.randomUUID()),
  };
}
