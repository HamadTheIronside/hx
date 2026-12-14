// The real store behind the gap plugin: one JSON file in the host's state directory, owner-only, replaced
// atomically. Self-contained (node: only), so the plugin loads by file path with nothing injected.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { GapDeps } from "./index.ts";

export interface RealGapOptions {
  /** Store file. Default: `$XDG_STATE_HOME/hx/gaps.json`, else `~/.local/state/hx/gaps.json`. */
  file?: string;
}

/** Where the host keeps its gaps when nothing else is configured. No IO. */
export function defaultGapFile(env: Record<string, string | undefined> = process.env, home = homedir()) {
  const state = env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : join(home, ".local/state");
  return join(state, "hx", "gaps.json");
}

/** File store on this machine. Nothing is read or created until a handler runs. */
export function realGapDeps(options: RealGapOptions = {}): GapDeps {
  // Settings may come from a host config: refuse anything but an absolute file path.
  if (!options || typeof options !== "object" || Array.isArray(options) || Object.keys(options).some(key => key !== "file")) {
    throw new Error('expected {"file": "/absolute/path.json"}');
  }
  if (options.file !== undefined && (typeof options.file !== "string" || !isAbsolute(options.file) || options.file.includes("\0") || options.file.endsWith("/"))) {
    throw new Error("file: expected an absolute file path");
  }
  const file = options.file ?? defaultGapFile();
  return {
    file,
    now: Date.now,
    id: randomUUID,
    read: async () => {
      try { return await readFile(file, "utf8"); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    write: async (text) => {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, text, { mode: 0o600, flag: "wx" });
        await rename(temp, file);
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
    },
  };
}
