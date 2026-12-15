// The real Mac behind the specs plugin: system_profiler, sysctl, ioreg and ifconfig by absolute path (launchd's PATH
// is minimal). Self-contained (node: and Bun only) and lazy: nothing runs until a request does.
import { spawnLines, type LineRunner } from '../disk/io.ts';
import type { DarwinSpecsDeps } from './darwin.ts';
import { SPECS_COMMAND_TIMEOUT_MS } from './io.ts';

/** One system_profiler run over every data type takes several seconds; bounded well inside the host's idle timeout. */
export const DARWIN_PROFILER_TIMEOUT_MS = 15_000;
/** sysctl exits nonzero for a key this Mac lacks but still prints the others. */
const NONZERO_OK = new Set(['/usr/sbin/sysctl']);

export interface RealDarwinSpecsOptions {
  now?: () => number;
  run?: LineRunner;
}

export function realDarwinSpecsDeps(options: RealDarwinSpecsOptions = {}): DarwinSpecsDeps {
  const run = options.run ?? spawnLines;
  return {
    now: options.now ?? Date.now,
    async run(argv) {
      const stop = AbortSignal.timeout(argv[0] === '/usr/sbin/system_profiler' ? DARWIN_PROFILER_TIMEOUT_MS : SPECS_COMMAND_TIMEOUT_MS);
      const lines: string[] = [];
      try { for await (const line of run(argv, stop)) lines.push(line); }
      catch {
        if (stop.aborted || !NONZERO_OK.has(argv[0]!) || !lines.length) return undefined;
      }
      return lines.join('\n');
    },
  };
}
