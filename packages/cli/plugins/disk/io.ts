// The real machine behind the disk plugin: /proc, statfs, lsblk, smartctl, zpool; on macOS the mount table, statfs
// and diskutil. Self-contained (node: and Bun only), so the plugin loads by file path on
// any light host without host-injected dependencies.
import { existsSync } from "node:fs";
import { readFile, readdir, realpath, stat, statfs } from "node:fs/promises";
import type { DiskDeps } from "./index.ts";
import { darwinPhysicalDisks } from "./darwin.ts";
import type { DiskInventory } from "./hardware.ts";

/** Lines of a command's stdout; throws when it exits nonzero, after yielding what it printed. */
export type LineRunner = (argv: string[], signal: AbortSignal) => AsyncIterable<string>;

/** Per-mount and per-command deadline. */
export const STATFS_TIMEOUT_MS = 3000;
const MAX_OUTPUT = 8 * 1024 * 1024;

/** A plain child process: no shell, C locale, bounded output, killed on abort. */
export const spawnLines: LineRunner = async function* (argv, signal) {
  signal.throwIfAborted();
  const child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: { ...process.env, LC_ALL: "C" } });
  const kill = () => { if (child.exitCode === null) child.kill("SIGKILL"); };
  signal.addEventListener("abort", kill, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of child.stdout) {
      total += chunk.byteLength;
      if (total > MAX_OUTPUT) throw new Error(`${argv[0]} output limit exceeded`);
      chunks.push(chunk);
    }
    const code = await child.exited;
    signal.throwIfAborted();
    const text = Buffer.concat(chunks).toString("utf8");
    for (const line of text.endsWith("\n") ? text.slice(0, -1).split("\n") : text ? text.split("\n") : []) yield line;
    if (code !== 0) throw new Error(`${argv[0]} failed`);
  } finally {
    kill();
    signal.removeEventListener("abort", kill);
  }
};

const read = (path: string) => readFile(path, "utf8").catch(() => undefined);

/** macOS `mount` output (`<device> on <path> (<type>, <options>)`) as /proc/mounts lines, for {@link parseMounts}. */
export function darwinMounts(text: string): string {
  const escape = (s: string) => s.replace(/[\\ \t\n]/g, (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}`);
  return text.split("\n").flatMap((line) => {
    const m = /^(.+?) on (\/.*) \(([^,()]+)[^()]*\)$/.exec(line);
    return m ? [`${escape(m[1]!)} ${escape(m[2]!)} ${m[3]!.trim()} rw 0 0`] : [];
  }).join("\n");
}

export interface RealDiskOptions {
  run?: LineRunner;
  /** virtiofs tag -> the machine that shares it. */
  shares?: Record<string, string>;
  /** node -> expected SATA ports, to report disks that are missing. */
  inventory?: Record<string, DiskInventory>;
  /** process.platform; default this process's. */
  platform?: string;
}

export function realDiskDeps(options: RealDiskOptions = {}): DiskDeps {
  const run = options.run ?? spawnLines;
  const inventory = options.inventory ?? {};
  const capture = async (argv: string[], signal: AbortSignal, allowNonzero = false) => {
    const lines: string[] = [];
    try { for await (const line of run(argv, signal)) lines.push(line); }
    catch (error) { if (!allowNonzero || signal.aborted || !lines.length) throw error; }
    return lines.join("\n");
  };
  if ((options.platform ?? process.platform) === "darwin") return {
    readMounts: () => capture(["/sbin/mount"], AbortSignal.timeout(STATFS_TIMEOUT_MS)).then(darwinMounts),
    physical: () => darwinPhysicalDisks((argv) => capture(argv, AbortSignal.timeout(STATFS_TIMEOUT_MS)).catch(() => undefined)),
    statfs,
    deviceId: async (path) => (await stat(path)).dev,
    timeout: (ms) => new Promise((resolve) => setTimeout(() => resolve("timeout"), ms).unref()),
  };
  return {
    shares: options.shares,
    hardware: {
      inventory: (node) => Object.hasOwn(inventory, node) ? inventory[node]! : {},
      read,
      resolve: (path) => realpath(path).catch(() => undefined),
      run: (argv) => capture(argv, AbortSignal.timeout(STATFS_TIMEOUT_MS), argv[0] === "smartctl").catch(() => undefined),
      vmConfigs: async () => {
        const dir = "/etc/pve/qemu-server";
        const files = await readdir(dir).catch(() => []);
        return Promise.all(files.filter((file) => /^\d+\.conf$/.test(file)).sort().map(async (file): Promise<[string, string]> =>
          [file.slice(0, -5), await read(`${dir}/${file}`) ?? ""]));
      },
    },
    readMounts: () => readFile("/proc/self/mounts", "utf8"),
    statfs,
    deviceId: async (path) => (await stat(path)).dev,
    timeout: (ms) => new Promise((resolve) => setTimeout(() => resolve("timeout"), ms).unref()),
    readZfs: async (skipDatasets) => {
      if (!existsSync("/dev/zfs") || !Bun.which("zpool") || !Bun.which("zfs")) return undefined;
      const stop = new AbortController();
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(STATFS_TIMEOUT_MS)]);
      try {
        const [pools, datasets] = await Promise.all([
          capture(["zpool", "list", "-Hp", "-o", "name,size,alloc,free,cap,health"], signal),
          skipDatasets ? "" : capture(["zfs", "list", "-Hp", "-t", "filesystem,volume", "-o", "name,type,usedbydataset,available,quota,refquota,reservation,refreservation"], signal),
        ]);
        return { pools, datasets };
      } finally { stop.abort(); }
    },
    // -xdev excludes child datasets; -quit avoids walking a large dataset once we find its own data.
    hasFiles: async (mount) => (await capture(["find", mount, "-xdev", "-mindepth", "1", "!", "-type", "d", "-print", "-quit"],
      AbortSignal.timeout(STATFS_TIMEOUT_MS))).length > 0,
  };
}
