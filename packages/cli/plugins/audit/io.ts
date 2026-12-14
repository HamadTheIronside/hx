// The real log behind the audit plugin: the newest part of the host's append-only JSON-lines file.
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { defaultAuditFile } from "../../src/host/audit-sink.ts";
import type { AuditDeps } from "./index.ts";

export interface RealAuditOptions {
  /** The audit file. Default: `$XDG_STATE_HOME/hx/audit.jsonl`, else `~/.local/state/hx/audit.jsonl`. */
  file?: string;
}

/** One request reads at most this much, from the end of the file. */
export const MAX_AUDIT_BYTES = 4 * 1024 * 1024;

export function realAuditDeps(options: RealAuditOptions = {}, maxBytes = MAX_AUDIT_BYTES): AuditDeps {
  if (!options || typeof options !== "object" || Array.isArray(options) || Object.keys(options).some(key => key !== "file")) {
    throw new Error('expected {"file": "/absolute/path.jsonl"}');
  }
  if (options.file !== undefined && (typeof options.file !== "string" || !isAbsolute(options.file) || options.file.includes("\0") || options.file.endsWith("/"))) {
    throw new Error("file: expected an absolute file path");
  }
  const file = options.file ?? defaultAuditFile();
  return {
    now: Date.now,
    read: async () => {
      let handle;
      try { handle = await open(file, "r"); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
      try {
        const { size } = await handle.stat();
        const start = Math.max(0, size - maxBytes);
        const buffer = Buffer.alloc(size - start);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
        const text = buffer.subarray(0, bytesRead).toString("utf8");
        // The first line of a tail is most likely cut.
        return { text: start ? text.slice(text.indexOf("\n") + 1) : text, truncated: start > 0 };
      } finally { await handle.close(); }
    },
  };
}
