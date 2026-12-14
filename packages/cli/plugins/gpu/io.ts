// The real machine behind the gpu plugin: sysfs and nvidia-smi. Self-contained (node: and Bun only), so the
// plugin loads by file path on any light host without host-injected dependencies.
import { readdir, readFile, realpath } from "node:fs/promises";
import { spawnLines, type LineRunner } from "../disk/io.ts";
import type { GpuDeps } from "./index.ts";

/** Per-command and per-file deadline: a wedged driver must not hang the answer. */
export const GPU_TIMEOUT_MS = 5000;

export interface RealGpuOptions {
  run?: LineRunner;
}

export function realGpuDeps(options: RealGpuOptions = {}): GpuDeps {
  const run = options.run ?? spawnLines;
  return {
    available: (tool) => Bun.which(tool) !== null,
    run: async (argv) => {
      const lines: string[] = [];
      for await (const line of run(argv, AbortSignal.timeout(GPU_TIMEOUT_MS))) lines.push(line);
      return lines;
    },
    read: (path) => readFile(path, { encoding: "utf8", signal: AbortSignal.timeout(GPU_TIMEOUT_MS) }).catch(() => undefined),
    list: (dir) => readdir(dir).catch(() => undefined),
    resolve: (path) => realpath(path).catch(() => undefined),
  };
}
