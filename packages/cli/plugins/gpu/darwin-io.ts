// The real Mac behind the gpu plugin: system_profiler, ioreg and sysctl by absolute path (launchd's PATH is minimal).
// Self-contained (node: and Bun only) and lazy: nothing runs until a request does.
import { spawnLines, type LineRunner } from "../disk/io.ts";
import type { DarwinGpuDeps } from "./darwin.ts";
import { GPU_TIMEOUT_MS } from "./io.ts";

/** system_profiler takes seconds even for one data type. */
export const DARWIN_PROFILER_TIMEOUT_MS = 10_000;

export interface RealDarwinGpuOptions {
  run?: LineRunner;
}

export function realDarwinGpuDeps(options: RealDarwinGpuOptions = {}): DarwinGpuDeps {
  const run = options.run ?? spawnLines;
  return {
    run: async (argv) => {
      const lines: string[] = [];
      const ms = argv[0] === "/usr/sbin/system_profiler" ? DARWIN_PROFILER_TIMEOUT_MS : GPU_TIMEOUT_MS;
      for await (const line of run(argv, AbortSignal.timeout(ms))) lines.push(line);
      return lines.join("\n");
    },
  };
}
