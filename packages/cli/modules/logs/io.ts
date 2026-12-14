// The real machine behind the logs module: journalctl as a plain child process, read line by line so a follow
// streams. Self-contained (Bun only), so the module loads by file path on any light host.
import type { JournalRunner, LogsDeps } from "./index.ts";

/** Longest journal entry accepted as one JSON line. */
export const MAX_LINE_CHARS = 1024 * 1024;
const MAX_STDERR = 4096;

/** The first `max` characters of a stream, which is drained to the end so the child never blocks on it. */
async function head(stream: ReadableStream<Uint8Array>, max: number) {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) if (text.length < max) text += decoder.decode(chunk, { stream: true });
  return text.slice(0, max);
}

/** journalctl's stdout as lines, no shell, C locale, no pager or colour. The child is killed when `signal`
 * aborts or the consumer stops early; a nonzero exit throws with journalctl's first stderr line. */
export const spawnJournal: JournalRunner = async function* (argv, signal) {
  signal.throwIfAborted();
  const child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { ...process.env, LC_ALL: "C", SYSTEMD_COLORS: "0", SYSTEMD_PAGER: "", PAGER: "" } });
  const kill = () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); };
  signal.addEventListener("abort", kill, { once: true });
  const stderr = head(child.stderr, MAX_STDERR).catch(() => "");
  try {
    const decoder = new TextDecoder();
    let pending = "";
    for await (const chunk of child.stdout) {
      const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
      pending = lines.pop()!;
      if (pending.length > MAX_LINE_CHARS) throw new Error(`${argv[0]} printed a line over ${MAX_LINE_CHARS} characters`);
      for (const line of lines) yield line;
    }
    pending += decoder.decode();
    if (pending) yield pending;
    const code = await child.exited;
    signal.throwIfAborted();
    if (code !== 0) {
      const detail = (await stderr).split("\n").find(line => line.trim())?.trim();
      throw new Error(`${argv[0]} exited with ${code}${detail ? `: ${detail}` : ""}`);
    }
  } finally {
    kill();
    signal.removeEventListener("abort", kill);
  }
};

export function realLogsDeps(): LogsDeps {
  return {
    run: spawnJournal,
    deadline: ms => AbortSignal.timeout(ms),
    every: (ms, tick) => {
      const timer = setInterval(tick, ms);
      return () => clearInterval(timer);
    },
  };
}
