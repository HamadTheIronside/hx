// What `specs --diff` compares: identity and static hardware only. Shared by the dashboard server (which keeps
// the snapshots) and the public client (which keeps them on this device).
import { SPECS_SECTIONS, type SpecRow, type Specs, type SpecsSectionName } from "../modules/specs/wire.ts";

export interface SpecChange {
  section: SpecsSectionName;
  id: string;
  kind: string;
  change: "added" | "removed" | "changed";
  before?: SpecRow["values"];
  after?: SpecRow["values"];
}

// Never sensor samples, link rates, governor, driver versions, power counters, serials or MACs.
const tracked = {
  system: ["vendor", "product", "chassisVendor", "chassisType", "boardVendor", "boardModel", "biosVendor", "biosVersion", "biosDate", "virtualization", "hypervisor", "hostNode", "vmId"],
  cpu: ["model", "architecture", "sockets", "cores", "pCores", "eCores", "threads", "vcpus", "l1dCache", "l1iCache", "l2Cache", "l3Cache"],
  memory: ["present", "sizeBytes", "type", "jedecMTs", "xmp1MTs", "xmp2MTs", "xmp3MTs", "expo1MTs", "expo2MTs", "configuredMTs", "vendor", "part", "rank", "ecc"],
  gpu: ["model", "vendor", "vramBytes", "pcieMaxGen", "pcieMaxWidth", "vbios"],
  storage: ["model", "kind", "sizeBytes", "firmware", "transport", "rotational", "zfsMembership"],
  network: ["model", "vendor", "pci"], pci: ["model", "vendor", "classCode"], usb: ["model", "usbId", "vendor"],
  sensors: [], displays: ["vendor", "model", "preferredResolution", "preferredRefreshHz"], battery: ["vendor", "model", "technology", "designWh"],
} satisfies Record<SpecsSectionName, string[]>;

/** The comparable part of an inventory; incomplete sections are left out. */
export function snapshotSpecs(s: Specs): Specs {
  return { ...s, sections: Object.fromEntries(SPECS_SECTIONS.flatMap((name) => {
    const sect = s.sections[name];
    if (!sect?.complete || !tracked[name].length) return [];
    return [[name, { complete: true, notes: [], rows: sect.rows.filter((r) => name === "memory" ? r.kind === "dimm" && r.values.present === true
      : name === "storage" ? r.kind === "disk" : name === "network" ? r.kind !== "virtual interface" : true).map((r) => ({
      id: r.id, kind: r.kind, values: Object.fromEntries(tracked[name].filter((k) => r.values[k] !== undefined).map((k) => [k, r.values[k]!])),
    })) }]];
  })) };
}

const rowKey = (r: SpecRow) => `${r.kind}/${r.id}`;

export function compareSpecs(previous: Specs | undefined, current: Specs): SpecChange[] {
  if (!previous) return [];
  return SPECS_SECTIONS.flatMap((section) => {
    const left = previous.sections[section], right = current.sections[section];
    if (!left?.complete || !right?.complete) return [];
    const before = new Map(left.rows.map((r) => [rowKey(r), r])), after = new Map(right.rows.map((r) => [rowKey(r), r]));
    return [...new Set([...before.keys(), ...after.keys()])].sort().flatMap((id): SpecChange[] => {
      const a = before.get(id), b = after.get(id), row = (a ?? b)!;
      const base = { section, id: row.id, kind: row.kind };
      if (!a || !b) return [{ ...base, change: a ? "removed" : "added", before: a?.values, after: b?.values }];
      // A field that is temporarily unavailable is not a configuration change.
      const changed = Object.keys(a.values).filter((k) => k in b.values && JSON.stringify(a.values[k]) !== JSON.stringify(b.values[k]));
      return changed.length ? [{ ...base, change: "changed", before: Object.fromEntries(changed.map((k) => [k, a.values[k]!])),
        after: Object.fromEntries(changed.map((k) => [k, b.values[k]!])) }] : [];
    });
  });
}
