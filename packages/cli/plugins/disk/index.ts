// Plugin `disk`: filesystem usage of this machine, from /proc/mounts (macOS: mount) + statfs (what `df` does, as data).
import { allDiskDescription, apfsContainer, type DiskGroup, type DiskView, type Filesystem, type PhysicalDisk } from "./wire.ts";
import { defineModule, type Schema } from "@hx-exec/sdk";
import { collectHardware, type HardwareDeps } from "./hardware.ts";
import { realDiskDeps, STATFS_TIMEOUT_MS } from "./io.ts";

export { STATFS_TIMEOUT_MS };

export interface StatfsResult {
  bsize: number;
  blocks: number;
  bfree: number;
  bavail: number;
}

export interface DiskDeps {
  shares?: Record<string, string>;
  readMounts: () => Promise<string>;
  hardware?: HardwareDeps;
  /** macOS: physical disks from diskutil, in place of `hardware`. */
  physical?: () => Promise<{ physicalDisks: PhysicalDisk[]; warnings: string[] }>;
  readZfs?: (skipDatasets: boolean) => Promise<{ pools: string; datasets: string } | undefined>;
  hasFiles?: (mount: string) => Promise<boolean>;
  deviceId?: (path: string) => Promise<number | undefined>;
  statfs: (path: string) => Promise<StatfsResult>;
  /** Resolves "timeout" after `ms`; a hung network mount must not hang the answer. */
  timeout: (ms: number) => Promise<"timeout">;
}

/** Kernel-internal and container filesystems: not storage anyone cares about. */
const PSEUDO_FSTYPES = new Set([
  "tmpfs", "devtmpfs", "squashfs", "overlay", "efivarfs", "ramfs", "proc", "sysfs", "devpts", "cgroup", "cgroup2", "securityfs", "debugfs",
  "tracefs", "configfs", "fusectl", "pstore", "bpf", "hugetlbfs", "mqueue", "binfmt_misc", "autofs", "nsfs", "rpc_pipefs", "selinuxfs",
  "fuse.lxcfs", "fuse.gvfsd-fuse", "fuse.portal", "fuse.snapfuse", "devfs",
]);
// macOS: the system volumes beside the Data volume (VM, Preboot, Update...) and Time Machine's local snapshots.
const SKIPPED_MOUNTS = /^\/(run|dev|sys|proc|snap)(\/|$)|^\/var\/lib\/docker\/|^\/nix\/store(\/|$)|^\/System\/Volumes\/(?!Data$)|^\/Volumes\/com\.apple\.TimeMachine\./;

/** A mount worth listing. `fstype` is empty when it is not known (the ssh `df` fallback on a system without `-T`). */
export function isStorage(device: string, fstype: string, mount: string): boolean {
  return !PSEUDO_FSTYPES.has(fstype || device) && device !== "/dev/fuse" && !SKIPPED_MOUNTS.test(mount);
}

/** /proc/mounts escapes space, tab, newline and backslash as \040 \011 \012 \134 (octal bytes). */
function unescapeMount(s: string): string {
  if (!s.includes("\\")) return s;
  const bytes: number[] = [];
  const raw = Buffer.from(s, "utf8");
  for (let i = 0; i < raw.length; i++) {
    const oct = raw[i] === 0x5c ? raw.subarray(i + 1, i + 4).toString("latin1") : "";
    if (/^[0-7]{3}$/.test(oct)) {
      bytes.push(parseInt(oct, 8));
      i += 3;
    } else bytes.push(raw[i]!);
  }
  return Buffer.from(bytes).toString("utf8");
}

export interface MountEntry {
  device: string;
  mount: string;
  fstype: string;
}

/** Real storage mounts in /proc/mounts order; an over-mounted path is listed once (the visible, last one). */
export function parseMounts(text: string, all = false): MountEntry[] {
  const byMount = new Map<string, MountEntry>();
  for (const line of text.split("\n")) {
    const f = line.split(" ");
    if (f.length < 3) continue;
    const [device, mount, fstype] = [unescapeMount(f[0]!), unescapeMount(f[1]!), f[2]!];
    byMount.delete(mount);
    byMount.set(mount, { device, mount, fstype });
  }
  return [...byMount.values()].filter((m) => all || isStorage(m.device, m.fstype, m.mount));
}

export async function diskUsage(deps: DiskDeps, all = false): Promise<Filesystem[]> {
  const mounts = parseMounts(await deps.readMounts(), all);
  const stats = await Promise.all(
    mounts.map(async (m) => {
      try {
        const s = await Promise.race([Promise.all([deps.statfs(m.mount),
          all && m.device.startsWith("/dev/") && m.fstype !== "btrfs" ? deps.deviceId?.(m.mount).catch(() => undefined) : undefined,
        ]), deps.timeout(STATFS_TIMEOUT_MS)]);
        return s === "timeout" ? undefined : s;
      } catch {
        return undefined; // not readable (permissions, vanished mount)
      }
    }),
  );
  const filesystems: Filesystem[] = [];
  mounts.forEach((m, i) => {
    const stat = stats[i];
    if (!stat || !all && stat[0].blocks <= 0) return;
    const [s, deviceId] = stat;
    const sizeBytes = s.blocks * s.bsize;
    const usedBytes = (s.blocks - s.bfree) * s.bsize;
    const availBytes = s.bavail * s.bsize;
    // df's rule: the share of what a non-root user can use that is taken, rounded up.
    const usable = usedBytes + availBytes;
    filesystems.push({ ...m, ...(deviceId === undefined ? {} : { deviceId }), sizeBytes, usedBytes, availBytes, usePct: usable > 0 ? Math.ceil((usedBytes * 100) / usable) : 0 });
  });
  return filesystems;
}

const network = /^(virtiofs|nfs4?|cifs|smb[23]?|smbfs|afpfs|webdav|9p|ceph|fuse\.(sshfs|glusterfs))$/;

export function groupFilesystems(rows: Filesystem[], all: boolean, shares: Record<string, string> = {}): DiskGroup[] {
  const groups = new Map<string, DiskGroup>();
  for (const row of rows) {
    const { device, fstype, mount, deviceId, sizeBytes, usedBytes, availBytes } = row;
    if (fstype === "zfs") continue;
    if (!all && (!sizeBytes || !isStorage(device, fstype, mount))) continue;
    const remoteType = fstype === "nfs4" ? "nfs" : fstype;
    const source = fstype === "virtiofs" ? device.replace(/\[\/.*\]$/, "") : device;
    const sharedFrom = fstype === "virtiofs" && Object.hasOwn(shares, source) ? shares[source] : undefined;
    const identity = sharedFrom ? ["shared", sharedFrom] : network.test(fstype) ? [remoteType, source]
      : device.startsWith("/dev/") && isStorage(device, fstype, mount) ? [fstype, deviceId ?? device] : [fstype, device, mount];
    const key = JSON.stringify(identity);
    const known = groups.get(key);
    if (known) { if (!known.mounts.includes(mount)) known.mounts.push(mount); continue; }
    const usable = usedBytes + availBytes;
    const container = fstype === "apfs" ? apfsContainer(device) : undefined;
    groups.set(key, { ...(container ? { sharedFrom: "APFS container " + container } : {}), device: sharedFrom ?? source, fstype, mounts: [mount], ...(sharedFrom ? { sharedFrom } : {
      sizeBytes, usedBytes, availBytes, usePct: usable > 0 ? 100 * usedBytes / usable : 0,
    }) });
  }
  return [...groups.values()];
}

async function zfsGroups(rows: Filesystem[], deps: DiskDeps, all: boolean, warnings: string[], skipDatasets: boolean): Promise<DiskGroup[]> {
  const zfsMounts = new Map<string, string[]>();
  for (const { fstype, device, mount } of rows) {
    if (fstype !== "zfs" || !all && !isStorage(device, fstype, mount)) continue;
    zfsMounts.set(device, [...(zfsMounts.get(device) ?? []), mount]);
  }
  const inventory = await deps.readZfs?.(skipDatasets).catch(() => {
    warnings.push("Could not read the ZFS inventory; pool or dataset totals are unavailable.");
    return undefined;
  });
  if (!inventory) {
    if (zfsMounts.size && !warnings.length) warnings.push("No ZFS pool inventory; dataset statfs values are only in raw rows.");
    return all ? [...zfsMounts].map(([device, mounts]) => ({ device, fstype: "zfs", mounts })) : [];
  }
  const parse = (input: string) => input.trimEnd().split("\n").filter(Boolean).map((line) => line.split("\t"));
  const pools = new Map<string, DiskGroup>();
  for (const [device, size, used, avail, cap, health] of parse(inventory.pools)) {
    if (!device || !health || [size, used, avail, cap].some((n) => !n || !/^\d+$/.test(n))) {
      warnings.push("Ignored an invalid ZFS pool row.");
      continue;
    }
    pools.set(device, { device, fstype: "zpool", mounts: zfsMounts.get(device) ?? [],
      sizeBytes: Number(size), usedBytes: Number(used), availBytes: Number(avail), usePct: Number(cap), health });
  }
  if (skipDatasets && pools.size) {
    warnings.push("ZFS dataset details skipped to avoid waking disks; pool totals are still shown.");
    return [...pools.values()].flatMap((pool) => [pool, ...(all ? [...zfsMounts].flatMap(([device, mounts]) =>
      device.startsWith(`${pool.device}/`) ? [{ device, fstype: "zfs", pool: pool.device, mounts }] : []) : [])]);
  }
  const candidates = new Map<string, DiskGroup[]>();
  const hasData = async (device: string, mount: string) => {
    if (!deps.hasFiles) return false;
    try { return await deps.hasFiles(mount); }
    catch { warnings.push(`Could not check whether ${device} contains files.`); return false; }
  };
  const datasets = await Promise.all(parse(inventory.datasets).map(async (cols): Promise<DiskGroup | undefined> => {
    const [device, type, own, avail, quota, refquota, reservation, refreservation] = cols;
    if (!device || (type !== "filesystem" && type !== "volume") || [own, avail, quota, refquota, reservation, refreservation]
      .some((value) => !value || !/^(?:\d+|-)$/.test(value))) return;
    const mounts = zfsMounts.get(device) ?? [];
    const pool = device.split("/", 1)[0]!;
    if (!pools.has(pool)) return;
    const limits = Object.fromEntries(Object.entries({ quotaBytes: quota, refquotaBytes: refquota,
      reservationBytes: reservation, refreservationBytes: refreservation }).filter(([, v]) => Number(v) > 0).map(([k, v]) => [k, Number(v)]));
    const usedBytes = Number(own);
    // Mounted containers consume metadata even when they have only empty dirs and child mountpoints.
    if (!all && !Object.keys(limits).length && !(mounts.length && usedBytes > 0 && await hasData(device, mounts[0]!))) return;
    return { device, fstype: type === "volume" ? "zvol" : "zfs", pool, mounts, ...limits, usedBytes,
      ...(Number(quota) > 0 || Number(refquota) > 0 ? { availBytes: Number(avail) } : {}) };
  }));
  for (const row of datasets) if (row?.pool) {
    const siblings = candidates.get(row.pool) ?? [];
    siblings.push(row);
    candidates.set(row.pool, siblings);
  }
  return [...pools.values()].flatMap((pool) => [pool, ...(candidates.get(pool.device) ?? [])]);
}

const text = { type: "string" } as const;
const number = { type: "number" } as const;
const bytes = { ...number, "x-hx-format": "bytes" } as const;
const counts = { sizeBytes: bytes, usedBytes: bytes, availBytes: bytes, usePct: { ...number, "x-hx-format": "percent" } } as const;
const common = { device: text, fstype: text };
const array = (items: Schema) => ({ type: "array", items } as const);
export const diskResponse = {
  type: "object",
  required: ["rows", "grouped", "warnings"],
  properties: {
    rows: array({ type: "object", properties: { ...common, mount: text, ...counts, deviceId: number },
      required: ["device", "fstype", "mount", ...Object.keys(counts)] }),
    grouped: array({ type: "object", properties: { ...common, mounts: array(text), ...counts, health: text, pool: text, sharedFrom: text,
      quotaBytes: bytes, refquotaBytes: bytes, reservationBytes: bytes, refreservationBytes: bytes },
      required: ["device", "fstype", "mounts"] }),
    physicalDisks: array({ type: "object", properties: { device: text, model: text, serial: text, sizeBytes: bytes,
      transport: text, type: text, power: text, smartHealth: text, tempC: { ...number, "x-hx-format": "celsius" },
      powerOnHours: number, uses: array(text) }, required: ["device", "type", "uses"] }),
    absentDisks: array({ type: "object", properties: { name: text, bus: text, state: text, link: text },
      required: ["name", "bus", "state", "link"] }),
    warnings: array(text),
  },
} as const;

export const diskPlugin = (deps: DiskDeps) => defineModule("disk", [
  {
    action: "usage",
    summary: "Filesystems, pools and physical disks of this machine",
    method: "GET",
    path: "/disk",
    hx: { readOnly: true, scope: "read" },
    query: { all: { type: "boolean", description: allDiskDescription } },
    response: diskResponse,
    handler: async ({ url, node }): Promise<DiskView> => {
      const [rows, hardware] = await Promise.all([diskUsage(deps, true), deps.hardware ? collectHardware(deps.hardware, node)
        : deps.physical?.().then(found => ({ ...found, absentDisks: [], skipDatasets: false }))]);
      const all = url.searchParams.get("all") === "true";
      const warnings = hardware?.warnings ?? [];
      const zfs = await zfsGroups(rows, deps, all, warnings, hardware?.skipDatasets ?? false);
      return { rows, grouped: [...groupFilesystems(rows, all, deps.shares), ...zfs],
        physicalDisks: hardware?.physicalDisks ?? [], absentDisks: hardware?.absentDisks ?? [], warnings: warnings.sort() };
    },
  },
]);

/** Loading this file by path (`{"modules": [".../disk/index.ts"]}`) serves the plugin on the real machine. */
export const procedures = diskPlugin(realDiskDeps());
