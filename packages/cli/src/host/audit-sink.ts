// The light host's durable audit sink (`ctx.audit` in the SDK): one JSON line per row, appended to an owner-only
// file in the host's state directory and flushed to disk before the row counts as recorded. Rows carry names,
// outcomes and ids only; procedures decide what goes in, the sink adds when and where.
import { mkdir, open } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

export type AuditRecord = Readonly<Record<string, string | number | boolean | null>>;
export type AuditSink = (row: AuditRecord) => Promise<void>;

/** `$XDG_STATE_HOME/hx/audit.jsonl`, else `~/.local/state/hx/audit.jsonl`. No IO. */
export function defaultAuditFile(env: Record<string, string | undefined> = process.env, home = homedir()) {
  const state = env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : join(home, ".local/state");
  return join(state, "hx", "audit.jsonl");
}

const SAFE = /^[\x20-\x7e]{0,512}$/;

/** Only flat, bounded, printable values: an audit row is never a carrier for request content. */
export function auditLine(row: AuditRecord, at: number, node: string): string {
  const out: Record<string, string | number | boolean | null> = { at: new Date(at).toISOString(), node };
  for (const [key, value] of Object.entries(row)) {
    if (!/^[a-z][A-Za-z]{0,31}$/.test(key) || key === "at" || key === "node") throw new Error(`audit: bad field ${JSON.stringify(key)}`);
    if (typeof value === "string" && !SAFE.test(value)) throw new Error(`audit: field ${key} is not a short printable string`);
    if (value !== null && !["string", "number", "boolean"].includes(typeof value)) throw new Error(`audit: field ${key} is not a scalar`);
    out[key] = value;
  }
  return JSON.stringify(out) + "\n";
}

/** Append-and-fsync sink on `file`; writes are serialized so lines never interleave. */
export function fileAuditSink(file: string, node: () => string, now: () => number, log: (line: string) => void): AuditSink {
  let chain = Promise.resolve();
  return (row) => {
    const line = auditLine(row, now(), node());
    const write = chain.then(async () => {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const handle = await open(file, "a", 0o600);
      try {
        await handle.write(line);
        await handle.datasync();
      } finally { await handle.close(); }
      log(`AUDIT ${line.trimEnd()}`);
    });
    chain = write.catch(() => {});
    return write;
  };
}
