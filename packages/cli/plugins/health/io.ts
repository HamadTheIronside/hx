// The real machine behind the health plugin: /proc, statfs, systemctl and timedatectl. Self-contained (node: and
// Bun only, plus the disk plugin's own IO), so the plugin loads by file path on any light host.
import { availableParallelism } from "node:os";
import { access, readdir, readFile } from "node:fs/promises";
import { realDiskDeps, spawnLines, type LineRunner } from "../disk/io.ts";
import type { HealthDeps } from "./index.ts";

/** Per-command deadline. */
export const HEALTH_COMMAND_TIMEOUT_MS = 3000;

export interface RealHealthOptions {
  run?: LineRunner;
  /** Whether a program is installed. Default: on PATH. */
  which?: (program: string) => boolean;
}

export function realHealthDeps(options: RealHealthOptions = {}): HealthDeps {
  const runLines = options.run ?? spawnLines;
  const which = options.which ?? ((program: string) => Bun.which(program) !== null);
  return {
    now: () => Date.now(),
    read: (path) => readFile(path, "utf8"),
    exists: (path) => access(path).then(() => true, () => false),
    list: (path) => readdir(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    }),
    cpuCount: () => availableParallelism(),
    run: async (argv) => {
      if (!which(argv[0]!)) return undefined;
      const lines: string[] = [];
      for await (const line of runLines(argv, AbortSignal.timeout(HEALTH_COMMAND_TIMEOUT_MS))) lines.push(line);
      return lines.join("\n");
    },
    disk: realDiskDeps({ run: options.run }),
    timeout: (ms) => new Promise((resolve) => setTimeout(() => resolve("timeout"), ms).unref()),
  };
}
