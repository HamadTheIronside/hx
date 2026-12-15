// The real Mac behind the health plugin: sysctl, launchctl, plutil and the disk plugin's mount table. Self-contained
// (node: and Bun only), and nothing runs until a check does.
import { availableParallelism, homedir, loadavg } from "node:os";
import { readdir } from "node:fs/promises";
import { realDiskDeps, spawnLines, type LineRunner } from "../disk/io.ts";
import type { HealthDarwinDeps } from "./darwin.ts";
import { HEALTH_COMMAND_TIMEOUT_MS } from "./io.ts";

export interface RealDarwinHealthOptions {
  run?: LineRunner;
}

export function realDarwinHealthDeps(options: RealDarwinHealthOptions = {}): HealthDarwinDeps {
  const runLines = options.run ?? spawnLines;
  return {
    now: () => Date.now(),
    loadavg: () => loadavg()[0]!,
    cpuCount: () => availableParallelism(),
    run: async (argv) => {
      const lines: string[] = [];
      for await (const line of runLines(argv, AbortSignal.timeout(HEALTH_COMMAND_TIMEOUT_MS))) lines.push(line);
      return lines.join("\n");
    },
    list: (path) => readdir(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    }),
    home: () => homedir(),
    disk: realDiskDeps({ run: options.run, platform: "darwin" }),
    timeout: (ms) => new Promise((resolve) => setTimeout(() => resolve("timeout"), ms).unref()),
  };
}
