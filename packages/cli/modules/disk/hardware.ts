import type { AbsentDisk, PhysicalDisk } from "./wire.ts";

// Deliberately omit filesystem signature columns: lsblk can read the block device when udev data is missing.
export const LSBLK_COMMAND = ["lsblk", "-bJ", "-o", "NAME,KNAME,TYPE,SIZE,MODEL,SERIAL,TRAN,ROTA,MOUNTPOINTS,MAJ:MIN,SUBSYSTEMS"];

export type DiskInventory = Record<string, { name: string; state: string }>;
export interface HardwareDeps {
  run: (argv: string[]) => Promise<string | undefined>;
  read?: (path: string) => Promise<string | undefined>;
  resolve?: (path: string) => Promise<string | undefined>;
  vmConfigs?: () => Promise<[id: string, text: string][]>;
  inventory?: (node: string) => DiskInventory;
}

interface Block {
  kname: string;
  type: string;
  size: number;
  model?: string | null;
  serial?: string | null;
  tran?: string | null;
  rota?: boolean;
  mountpoints?: (string | null)[];
  "maj:min"?: string;
  subsystems?: string | null;
  children?: Block[];
}

interface Smart {
  smartctl?: { exit_status?: number; messages?: { string?: string }[] };
  power_mode?: { name?: string };
  nvme_smart_health_information_log?: { percentage_used?: number };
  smart_status?: { passed?: boolean };
  temperature?: { current?: number };
  power_on_time?: { hours?: number };
}

async function smart(deps: HardwareDeps, disk: PhysicalDisk): Promise<Partial<InventoryDisk>> {
  const ata = disk.transport === "sata" || disk.transport === "ata";
  const nvme = disk.type === "NVMe";
  const noData = { power: "unknown" };
  // USB bridges and non-ATA SCSI devices do not reliably support the ATA check. Never auto-detect a SMART device
  // type or retry without the guard. NVMe has no rotating media or ATA standby mode.
  if (!ata && !nvme) return noData;
  const raw = await deps.run(["smartctl", "-d", ata ? "ata" : "nvme",
    ...(ata ? ["-n", "standby,100,101"] : []), "-j", "-H", "-A", `/dev/${disk.device}`]);
  let value: Smart;
  try { value = JSON.parse(raw ?? "null") ?? {}; } catch { return noData; }
  const messages = value.smartctl?.messages?.map((message) => message.string ?? "").join(" ") ?? "";
  const mode = `${value.power_mode?.name ?? ""} ${messages}`;
  const status = value.smartctl?.exit_status;
  if (ata && status === 100 && /\b(?:STANDBY|SLEEP)\b/i.test(mode)) return { power: "sleeping" };
  if (status === undefined || status === 101 || (status & 3) !== 0 || ata && !/\b(?:ACTIVE|IDLE)\b/i.test(mode)) return noData;
  const passed = value.smart_status?.passed;
  const wearPct = value.nvme_smart_health_information_log?.percentage_used;
  const tempC = value.temperature?.current;
  const powerOnHours = value.power_on_time?.hours;
  return { power: "awake", ...(typeof passed === "boolean" ? { smartHealth: passed ? "PASSED" : "FAILED" } : {}),
    ...(Number.isFinite(wearPct) ? { wearPct } : {}), ...(Number.isFinite(tempC) ? { tempC } : {}), ...(Number.isFinite(powerOnHours) ? { powerOnHours } : {}) };
}

function poolMembers(status: string) {
  const uses: { path: string; label: string }[] = [];
  let pool = "";
  let role = "";
  let groups: { name: string; indent: number }[] = [];
  for (const line of status.split("\n")) {
    const poolName = /^\s*pool:\s+(\S+)/.exec(line)?.[1];
    if (poolName) { pool = poolName; role = ""; groups = []; continue; }
    if (!pool) continue;
    if (/^\s*errors:/.test(line)) { pool = ""; continue; }
    const row = /^(\s+)(\S+)(?:\s|$)/.exec(line);
    if (!row) continue;
    const padding = row[1]!;
    const name = row[2]!;
    if (/^(logs|cache|spares|special|dedup)$/.test(name)) { role = name; groups = []; continue; }
    const indent = padding.length;
    groups = groups.filter((group) => group.indent < indent);
    if (!name.startsWith("/dev/")) {
      if (/^(mirror|raidz\d*|draid\d*[:\w]*|replacing|spare)-\d+$/.test(name)) groups.push({ name, indent });
      continue;
    }
    const group = groups.find((entry) => entry.name.startsWith("mirror-")) ?? groups[0];
    const member = group ? `${group.name.startsWith("mirror-") ? "mirror member" : "vdev member"}: ${group.name}` : "vdev";
    uses.push({ path: name, label: `${pool} (${role ? `${role}, ` : ""}${member})` });
  }
  return uses;
}

const kernelName = /^[a-zA-Z0-9][a-zA-Z0-9_!.+-]*$/;
const sataPort = /^ata\d+$/;
const isRaid = (block: Block) => /^(raid\d+|md)$/.test(block.type) && /^md\d+$/.test(block.kname);
const isDisk = (block: Block) => block.type === "disk" && !/^(?:loop|zram|zd|ram)\d|^dm-/.test(block.kname);

function descendants(block: Block): Block[] {
  return [block, ...(block.children ?? []).flatMap(descendants)];
}

function sataLinks(log: string) {
  const links = new Map<string, "up" | "down">();
  for (const m of log.matchAll(/\b(ata\d+): SATA link (up|down)\b/g)) links.set(m[1]!, m[2] as "up" | "down");
  return links;
}

export type InventoryDisk = PhysicalDisk & { wearPct?: number; firmware?: string; zfsMembership?: string[]; location?: string; rotational?: boolean };
export async function collectHardware(deps: HardwareDeps, node: string, readSmart = true, specs?: { bareMetal: boolean; reveal: boolean }) {
  const inventory = Object.entries(deps.inventory?.(node) ?? {}).filter(([bus]) => sataPort.test(bus));
  const [lsblk, status, configs] = await Promise.all([
    deps.run(LSBLK_COMMAND), deps.run(["zpool", "status", "-LP"]), deps.vmConfigs?.(),
  ]);
  let blocks: Block[];
  try {
    blocks = JSON.parse(lsblk ?? "null")?.blockdevices;
    if (!Array.isArray(blocks)) throw new Error("lsblk did not return a block device tree");
  } catch {
    return { physicalDisks: [], absentDisks: [], skipDatasets: true, warnings: ["Physical disk inventory unavailable (lsblk)."] };
  }
  const devices = new Map<string, Block>();
  for (const block of blocks.flatMap(descendants)) {
    if (kernelName.test(block.kname) && (isDisk(block) || isRaid(block))) devices.set(block.kname, block);
  }
  const pools = poolMembers(status ?? "");
  const references = [...pools];
  for (const [id, config] of configs ?? []) {
    // Ignore snapshot sections: only the current VM config can claim the disk.
    for (const line of config.split("\n")) {
      if (line.startsWith("[")) break;
      const m = /^(scsi|sata|virtio|ide)\d+:\s*(?:file=)?(\/dev\/disk\/by-id\/[^,\s]+)(?:,|\s|$)/.exec(line);
      if (m) references.push({ path: m[2]!, label: `VM ${id} passthrough (${line.split(":", 1)[0]})` });
    }
  }
  const resolved = await Promise.all(references.map(async ({ path, label }) => ({
    label, path: deps.resolve ? await deps.resolve(path) ?? path : path,
  })));
  const foundPorts = new Set<string>();
  let skipDatasets = false;
  const physicalDisks = await Promise.all([...devices.values()].sort((a, b) => a.kname.localeCompare(b.kname)).map(async (block): Promise<InventoryDisk> => {
    const { kname, model, serial, tran, subsystems } = block;
    const tree = descendants(block);
    const memberPaths = new Set(tree.filter((part) => kernelName.test(part.kname)).map((part) => `/dev/${part.kname}`));
    const uses = new Set<string>();
    const zfsMembership = specs ? resolved.slice(0, pools.length).filter(ref => memberPaths.has(ref.path)).map(x => x.label) : [];
    for (const ref of resolved) if (memberPaths.has(ref.path)) uses.add(ref.label);
    for (const part of tree) {
      for (const mount of part.mountpoints ?? []) if (mount) uses.add(`mounted at ${mount}`);
      if (part.type === "lvm" || (/^\d+:\d+$/.test(part["maj:min"] ?? "") &&
        /(?:^|\n)E:ID_FS_TYPE=LVM2_member(?:\n|$)/.test(await deps.read?.(`/run/udev/data/b${part["maj:min"]}`) ?? ""))) uses.add("LVM PV");
      if (part !== block && isRaid(part)) uses.add(`member of ${part.kname}`);
      if (part.type === "crypt") uses.add(`encrypted volume ${part.kname}`);
    }
    if (inventory.length && !isRaid(block)) {
      const path = await deps.resolve?.(`/sys/class/block/${kname}/device`);
      const port = /\/(ata\d+)\//.exec(path ?? "")?.[1];
      if (port) foundPorts.add(port);
    }
    const virtual = (specs && !specs.bareMetal) || /(?:^|:)virtio(?:$|:)|(?:^|:)xen(?:$|:)/.test(subsystems ?? "") || /\b(?:QEMU|VBOX|VMware|Virtual)\b/i.test(model ?? "") || /^(vd|xvd)[a-z]+$/.test(kname);
    const type = isRaid(block) ? "RAID" : virtual ? "virtual" : tran === "nvme" || /^nvme\d+n\d+$/.test(kname) ? "NVMe"
      : block.rota === true ? "HDD" : block.rota === false ? "SSD" : "unknown";
    const transport = tran || (type === "NVMe" ? "nvme" : subsystems?.includes(":virtio") || /^vd[a-z]/.test(kname) ? "virtio" : undefined);
    const serialText = serial?.trim();
    const disk: InventoryDisk = { device: kname, ...(model?.trim() ? { model: model.trim() } : {}),
      ...(Number.isFinite(block.size) ? { sizeBytes: block.size } : {}), ...(serialText ? { serial: specs ? specs.reveal ? serialText : "[redacted]" : serialText.length > 6 ? `…${serialText.slice(-6)}` : serialText } : {}),
      ...(transport ? { transport } : {}), type, uses: [...uses] };
    const physical = type !== "virtual" && type !== "RAID";
    const health: Partial<PhysicalDisk> = physical && readSmart ? await smart(deps, disk) : {};
    // Dataset enumeration and walking mounted datasets can hit disk. If a standby-capable
    // device might back ZFS and was not proven awake, present pool totals without probing it.
    if (physical && type !== "NVMe" && health.power !== "awake" && (type !== "SSD" || health.power === "sleeping" || ["sata", "ata", "usb"].includes(transport ?? ""))) skipDatasets = true;
    if (!specs) {
      const { wearPct: _, ...legacyHealth } = health as Partial<InventoryDisk>;
      return { ...disk, ...legacyHealth };
    }
    const [scsiRev, nvmeRev, devicePath] = await Promise.all([
      deps.read?.(`/sys/class/block/${kname}/device/rev`), deps.read?.(`/sys/class/block/${kname}/device/firmware_rev`),
      deps.resolve?.(`/sys/class/block/${kname}`),
    ]);
    // The topology path does not contain udev by-id links or raw identifiers.
    const location = devicePath?.replace(/\/host\d+\/target\d+(?::\d+)+\/\d+(?::\d+)+\/block\/[^/]+$/, '')
      .replace(/\/nvme\/nvme\d+\/nvme\d+n(\d+)$/, '/nvme/namespace-$1');
    return { ...disk, ...health, zfsMembership: [...new Set(zfsMembership)].sort(), ...(location ? { location } : {}),
      ...(nvmeRev?.trim() || scsiRev?.trim() ? { firmware: (nvmeRev?.trim() || scsiRev?.trim())! } : {}),
      ...(physical && typeof block.rota === 'boolean' ? { rotational: block.rota } : {}),
    };
  }));
  const missing = inventory.filter(([bus]) => !foundPorts.has(bus));
  const links = missing.length ? sataLinks(await deps.run(["dmesg"]) ?? "") : new Map<string, "up" | "down">();
  const absentDisks: AbsentDisk[] = missing.map(([bus, expected]) => ({ bus, ...expected, link: links.get(bus) ?? "unknown" }));
  return { physicalDisks, absentDisks, skipDatasets, warnings: [] };
}
