// The real machine behind the specs plugin: sysfs, /proc and standard inventory tools. Self-contained (node: and
// Bun only), so the plugin loads by file path on any light host without host-injected dependencies.
import { readFile, readdir, realpath } from 'node:fs/promises';
import type { DiskInventory } from '../disk/hardware.ts';
import { realDiskDeps, spawnLines, type LineRunner } from '../disk/io.ts';
import type { SpecsDeps } from './index.ts';

/** Per-command deadline; smartctl keeps the disk plugin's own guard and deadline. */
export const SPECS_COMMAND_TIMEOUT_MS = 2500;
/** Tools whose nonzero exit still carries the answer on stdout. */
const NONZERO_OK = new Set(['systemd-detect-virt', 'mokutil']);

export interface RealSpecsOptions {
  now?: () => number;
  run?: LineRunner;
  /** node -> expected SATA ports, to report ports whose disk is missing. */
  inventory?: Record<string, DiskInventory>;
}

export function realSpecsDeps(options: RealSpecsOptions = {}): SpecsDeps {
  const run = options.run ?? spawnLines;
  // The Linux inventory tools (lsblk, smartctl) whatever the platform; macOS has its own specs backend.
  const hardware = realDiskDeps({ run, platform: 'linux', ...(options.inventory ? { inventory: options.inventory } : {}) }).hardware!;
  return {
    now: options.now ?? Date.now,
    available: tool => Boolean(Bun.which(tool)),
    inventory: hardware.inventory,
    read: path => readFile(path, 'utf8').catch(() => undefined),
    binary: path => readFile(path).catch(() => undefined),
    list: path => readdir(path).then(xs => xs.sort()).catch(() => []),
    resolve: path => realpath(path).catch(() => undefined),
    async run(argv) {
      if (!Bun.which(argv[0]!)) return undefined;
      if (argv[0] === 'smartctl') return hardware.run(argv);
      const stop = AbortSignal.timeout(SPECS_COMMAND_TIMEOUT_MS);
      const lines: string[] = [];
      try { for await (const line of run(argv, stop)) lines.push(line); }
      catch {
        if (stop.aborted || !NONZERO_OK.has(argv[0]!) || !lines.length) return undefined;
      }
      return lines.join('\n');
    },
  };
}
