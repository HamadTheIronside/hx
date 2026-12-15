// macOS physical disks from diskutil: whole physical disks, their size, bus and SMART status, and the mounted APFS
// volumes whose container lives on them. diskutil answers in property lists; `parsePlist` reads the XML form.
import type { PhysicalDisk } from "./wire.ts";

export type PlistValue = string | number | boolean | PlistValue[] | { [key: string]: PlistValue };

const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** An XML property list (the subset diskutil and launchd write); throws on anything else. */
export function parsePlist(xml: string): PlistValue {
  const tokens = [...xml.replace(/<\?xml[^>]*\?>|<!DOCTYPE[^>]*>|<!--[\s\S]*?-->/g, "")
    .matchAll(/<(\/?)(\w+)(\/?)>([^<]*)/g)].map(([, close, tag, empty, text]) => ({ close: close === "/", tag: tag!, empty: empty === "/", text: text! }));
  let i = 0;
  const expect = (tag: string) => {
    const t = tokens[i++];
    if (!t?.close || t.tag !== tag) throw new Error(`plist: expected </${tag}>`);
  };
  const value = (): PlistValue => {
    const t = tokens[i++];
    if (!t || t.close) throw new Error("plist: expected a value");
    switch (t.tag) {
      case "plist": { const v = value(); expect("plist"); return v; }
      case "true": case "false": if (!t.empty) expect(t.tag); return t.tag === "true";
      case "string": case "date": case "data": if (t.empty) return ""; expect(t.tag); return unescape(t.text);
      case "integer": case "real": { expect(t.tag); const n = Number(t.text.trim()); if (!Number.isFinite(n)) throw new Error("plist: bad number"); return n; }
      case "array": {
        const out: PlistValue[] = [];
        if (t.empty) return out;
        while (!(tokens[i]?.close && tokens[i]!.tag === "array")) out.push(value());
        i++;
        return out;
      }
      case "dict": {
        const out: { [key: string]: PlistValue } = {};
        if (t.empty) return out;
        while (!(tokens[i]?.close && tokens[i]!.tag === "dict")) {
          const k = tokens[i++];
          if (!k || k.close || k.tag !== "key") throw new Error("plist: expected a key");
          expect("key");
          out[unescape(k.text)] = value();
        }
        i++;
        return out;
      }
      default: throw new Error(`plist: unexpected <${t.tag}>`);
    }
  };
  return value();
}

type Dict = { [key: string]: PlistValue };
const dict = (v: PlistValue | undefined): Dict => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const list = (v: PlistValue | undefined): PlistValue[] => (Array.isArray(v) ? v : []);
const str = (v: PlistValue | undefined) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** Whole disk of a partition or volume identifier: disk0s2 -> disk0. */
const whole = (id: string) => /^(disk\d+)/.exec(id)?.[1] ?? id;

/**
 * Physical disks from `diskutil list -plist physical` (which disks), `diskutil list -plist` (APFS containers and
 * their volumes) and `diskutil info -plist <disk>` per disk. `run` answers a command's stdout, undefined on failure.
 */
export async function darwinPhysicalDisks(run: (argv: string[]) => Promise<string | undefined>): Promise<{ physicalDisks: PhysicalDisk[]; warnings: string[] }> {
  const read = async (argv: string[]) => { const out = await run(argv); return out === undefined ? undefined : dict(parsePlist(out)); };
  let physical: Dict | undefined, all: Dict | undefined;
  try { [physical, all] = await Promise.all([read(["/usr/sbin/diskutil", "list", "-plist", "physical"]), read(["/usr/sbin/diskutil", "list", "-plist"])]); }
  catch { physical = undefined; }
  if (!physical) return { physicalDisks: [], warnings: ["Physical disk inventory unavailable (diskutil)."] };
  const ids = list(physical.WholeDisks).map(str).filter((id): id is string => !!id);
  // Mount points of the volumes in each APFS container, by the whole disks holding the container's physical stores.
  const uses = new Map<string, Set<string>>();
  for (const entry of list(all?.AllDisksAndPartitions).map(dict)) {
    const stores = list(entry.APFSPhysicalStores).map(s => str(dict(s).DeviceIdentifier)).filter((s): s is string => !!s);
    const mounts = list(entry.APFSVolumes).map(v => str(dict(v).MountPoint)).filter((m): m is string => !!m);
    for (const store of stores) for (const mount of mounts) {
      const set = uses.get(whole(store)) ?? new Set<string>();
      set.add(`mounted at ${mount}`);
      uses.set(whole(store), set);
    }
    for (const part of list(entry.Partitions).map(dict)) {
      const id = str(part.DeviceIdentifier), mount = str(part.MountPoint);
      if (id && mount) uses.set(whole(id), (uses.get(whole(id)) ?? new Set()).add(`mounted at ${mount}`));
    }
  }
  const warnings: string[] = [];
  const disks = await Promise.all(ids.map(async (id): Promise<PhysicalDisk> => {
    let info: Dict = {};
    try { info = (await read(["/usr/sbin/diskutil", "info", "-plist", id])) ?? {}; }
    catch { warnings.push(`Could not read diskutil info for ${id}.`); }
    const bus = str(info.BusProtocol);
    const smart = str(info.SMARTStatus);
    const size = typeof info.TotalSize === "number" ? info.TotalSize : typeof info.Size === "number" ? info.Size : undefined;
    const type = bus && /pci|nvme|fabric/i.test(bus) ? "NVMe" : info.SolidState === true ? "SSD" : info.SolidState === false ? "HDD" : "disk";
    const model = str(info.MediaName) ?? str(info.IORegistryEntryName);
    return { device: `/dev/${id}`, ...(model ? { model } : {}), ...(size ? { sizeBytes: size } : {}), ...(bus ? { transport: bus.toLowerCase() } : {}), type,
      ...(smart === "Verified" ? { smartHealth: "PASSED" } : smart === "Failing" ? { smartHealth: "FAILED" } : {}),
      uses: [...(uses.get(id) ?? [])].sort() };
  }));
  return { physicalDisks: disks, warnings };
}
