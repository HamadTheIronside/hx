// macOS backend of the specs plugin: one system_profiler run, sysctl, ioreg (the serial, which `-detailLevel mini`
// leaves out) and ifconfig (MACs and link state). Same wire as Linux; what macOS cannot answer unprivileged is a note
// on an incomplete section.
import { displaysGpus } from '../gpu/darwin.ts';
import { isDict, parsePlist } from '../gpu/plist.ts';
import { identifier, row, section, specsProcedures, specsSettings, text } from './index.ts';
import type { SpecRow, SpecSection, Specs } from './wire.ts';

export interface DarwinSpecsDeps {
  now(): number;
  /** stdout of a bounded command, or undefined when it fails without output or times out. */
  run(argv: string[]): Promise<string | undefined>;
}

const PROFILER_TYPES = ['SPHardwareDataType', 'SPSoftwareDataType', 'SPMemoryDataType', 'SPDisplaysDataType', 'SPStorageDataType',
  'SPNVMeDataType', 'SPNetworkDataType', 'SPUSBDataType', 'SPUSBHostDataType', 'SPAirPortDataType', 'SPPowerDataType'];
// Keys missing on some Macs (perflevels on Intel) come last, so an unknown key cannot hide the others.
const SYSCTL_KEYS = ['hw.model', 'machdep.cpu.brand_string', 'hw.machine', 'hw.ncpu', 'hw.physicalcpu', 'hw.memsize', 'kern.osproductversion',
  'kern.osrelease', 'kern.boottime', 'kern.hv_vmm_present', 'hw.l1icachesize', 'hw.l1dcachesize', 'hw.l2cachesize',
  'hw.perflevel0.physicalcpu', 'hw.perflevel1.physicalcpu'];
export const DARWIN_SPECS_COMMANDS = {
  profiler: ['/usr/sbin/system_profiler', '-json', '-detailLevel', 'mini', ...PROFILER_TYPES],
  sysctl: ['/usr/sbin/sysctl', ...SYSCTL_KEYS],
  platform: ['/usr/sbin/ioreg', '-r', '-d', '1', '-w', '0', '-c', 'IOPlatformExpertDevice', '-a'],
  ifconfig: ['/sbin/ifconfig', '-a'],
} as const;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Obj : {};
const objs = (v: unknown): Obj[] => Array.isArray(v) ? v.filter((x): x is Obj => typeof x === 'object' && x !== null && !Array.isArray(x)) : [];
const str = (v: unknown) => typeof v === 'string' ? text(v) : typeof v === 'number' ? String(v) : undefined;
const num = (v: unknown) => typeof v === 'number' ? v : typeof v === 'string' && /^-?\d+(?:\.\d+)?$/.test(v.trim()) ? Number(v) : undefined;
const yes = (v: unknown) => v === undefined ? undefined : /^(?:true|yes|sppower_yes|spdisplays_yes)$/i.test(String(v));
/** system_profiler's "16 GB" (binary units). */
const bytes = (v: unknown) => {
  const m = /^(\d+(?:\.\d+)?)\s*([KMGT])B$/i.exec(str(v) ?? '');
  return m ? Math.round(Number(m[1]) * 1024 ** ('KMGT'.indexOf(m[2]!.toUpperCase()) + 1)) : undefined;
};
const cache = (n: number | undefined) => n === undefined ? undefined : n >= 1024 ** 2 ? `${n / 1024 ** 2} MiB` : `${n / 1024} KiB`;
const strip = (v: unknown, prefix: string) => str(v)?.replace(new RegExp(`^${prefix}`), '');
const unavailable = (tool: string) => `unavailable: ${tool} did not return data`;
const PROFILER = unavailable('system_profiler');

/** `sysctl a b` lines ("key: value"), tolerant of keys the machine does not have. */
export function parseSysctl(out: string | undefined): Record<string, string> {
  return Object.fromEntries((out ?? '').split('\n').flatMap(l => { const m = /^([a-z]\w*(?:\.\w+)+): (.*)$/.exec(l); return m ? [[m[1]!, m[2]!.trim()]] : []; }));
}

export interface DarwinInterface { flags: string[]; mac?: string; status?: string; speedMbps?: number; duplex?: string }
/** `ifconfig -a` blocks by interface. */
export function parseIfconfig(out: string | undefined): Map<string, DarwinInterface> {
  const found = new Map<string, DarwinInterface>();
  let current: DarwinInterface | undefined;
  for (const line of (out ?? '').split('\n')) {
    const head = /^([\w.-]+): flags=\w+<([^>]*)>/.exec(line);
    if (head) { current = { flags: head[2]!.split(',').filter(Boolean) }; found.set(head[1]!, current); continue; }
    if (!current) continue;
    const ether = /^\s+ether ([\da-f]{2}(?::[\da-f]{2}){5})\b/i.exec(line);
    if (ether) current.mac = ether[1]!.toLowerCase();
    const status = /^\s+status: (\w+)/.exec(line);
    if (status) current.status = status[1];
    const media = /^\s+media: .*\((\d+)(G?)base[^\s<)]*\s*(?:<([^>]*)>)?/.exec(line);
    if (media) {
      current.speedMbps = Number(media[1]) * (media[2] ? 1000 : 1);
      current.duplex = /full-duplex/.test(media[3] ?? '') ? 'full' : /half-duplex/.test(media[3] ?? '') ? 'half' : undefined;
    }
  }
  return found;
}

function system(hw: Obj, sw: Obj, k: Record<string, string>, serial: string | undefined, reveal: boolean, profiled: boolean): SpecSection {
  const boot = /\bsec = (\d+)/.exec(k['kern.boottime'] ?? '')?.[1];
  const vm = k['kern.hv_vmm_present'];
  const sip = strip(sw.system_integrity, 'integrity_');
  return section([row('system', 'system', {
    vendor: 'Apple Inc.', product: str(hw.machine_name), model: str(hw.machine_model) ?? text(k['hw.model']), modelNumber: str(hw.model_number),
    chip: str(hw.chip_type), serial: identifier(str(hw.serial_number) ?? serial, reveal), firmware: str(hw.boot_rom_version),
    os: str(sw.os_version) ?? (k['kern.osproductversion'] ? `macOS ${k['kern.osproductversion']}` : undefined),
    kernel: str(sw.kernel_version) ?? (k['kern.osrelease'] ? `Darwin ${k['kern.osrelease']}` : undefined),
    virtualization: vm === '1' ? 'vm' : vm === '0' ? 'none' : 'unknown',
    secureBoot: 'unavailable: needs root (bputil)', sip,
    bootedAt: boot ? new Date(Number(boot) * 1000).toISOString() : undefined,
  })], profiled ? [] : [PROFILER], Object.keys(hw).length > 0 || Object.keys(k).length > 0);
}

function cpu(hw: Obj, k: Record<string, string>): SpecSection {
  const procs = /^proc (\d+):(\d+):(\d+)/.exec(str(hw.number_processors) ?? '');
  const p = num(k['hw.perflevel0.physicalcpu']) ?? num(procs?.[2]), e = num(k['hw.perflevel1.physicalcpu']) ?? num(procs?.[3]);
  const model = text(k['machdep.cpu.brand_string']) ?? str(hw.chip_type);
  return section([row('cpu', 'processor', {
    model, architecture: text(k['hw.machine']),
    cores: num(k['hw.physicalcpu']) ?? (p !== undefined && e !== undefined ? p + e : undefined) ?? num(procs?.[1]),
    pCores: e !== undefined ? p : undefined, eCores: e, threads: num(k['hw.ncpu']) ?? num(procs?.[1]),
    l1dCache: cache(num(k['hw.l1dcachesize'])), l1iCache: cache(num(k['hw.l1icachesize'])), l2Cache: cache(num(k['hw.l2cachesize'])),
  })], ['unavailable: CPU frequency and temperature need root (powermetrics)', ...(model ? [] : [unavailable('sysctl')])], model !== undefined);
}

function memory(items: Obj[], k: Record<string, string>, reveal: boolean, profiled: boolean): SpecSection {
  const total = num(k['hw.memsize']);
  const unified = items.filter(x => x.SPMemoryDataType !== undefined).map(x => row('unified memory', 'unified memory', {
    present: true, sizeBytes: bytes(x.SPMemoryDataType), type: str(x.dimm_type), vendor: str(x.dimm_manufacturer),
  }));
  // Intel Macs list DIMM slots.
  const dimms = items.flatMap(x => objs(x._items)).map((x, i) => {
    const sizeBytes = bytes(x.dimm_size), empty = /empty/i.test(String(x.dimm_size ?? x.dimm_status));
    return row(str(x._name) ?? `slot ${i + 1}`, 'dimm', { present: sizeBytes !== undefined ? true : empty ? false : undefined,
      sizeBytes, type: empty ? undefined : str(x.dimm_type), configuredMTs: num(/^(\d+)/.exec(str(x.dimm_speed) ?? '')?.[1]), vendor: str(x.dimm_manufacturer),
      part: str(x.dimm_part_number), serial: identifier(str(x.dimm_serial_number), reveal) });
  });
  return section([row('memory', 'physical memory', { installedBytes: total, usableBytes: total, slots: dimms.length || undefined }), ...unified, ...dimms],
    total === undefined ? [unavailable('sysctl')] : profiled ? [] : [PROFILER], total !== undefined);
}

const GPU_VENDOR = { nvidia: 'NVIDIA', amd: 'AMD', intel: 'Intel', other: undefined } as const;
function gpu(items: unknown, profiled: boolean): SpecSection {
  const rows = displaysGpus(items).map((g, i, all) => row(all.filter(x => x.bus === g.bus).length > 1 ? `${g.bus}-${i + 1}` : g.bus, 'GPU', {
    model: g.model, vendor: g.apple ? 'Apple' : GPU_VENDOR[g.vendor], cores: g.cores, metal: g.metal, vramBytes: g.vramBytes,
  }));
  return section(rows, profiled ? [] : [PROFILER], profiled);
}

function displays(items: unknown, profiled: boolean): SpecSection {
  const res = (v: unknown) => /^(\d+) x (\d+)/.exec(str(v) ?? '');
  const rows = objs(items).flatMap(g => objs(g.spdisplays_ndrvs)).filter(d => yes(d.spdisplays_online) !== false).map((d, i) => {
    const pixels = res(d._spdisplays_pixels), ui = res(d._spdisplays_resolution);
    return row(str(d._name) ?? `display ${i + 1}`, 'connected display', {
      model: str(d._name), preferredResolution: pixels ? `${pixels[1]}×${pixels[2]}` : undefined,
      resolutions: ui ? [`${ui[1]}×${ui[2]}`] : undefined, refreshHz: num(/@ ([\d.]+)\s*Hz/i.exec(str(d._spdisplays_resolution) ?? '')?.[1]),
      connection: strip(d.spdisplays_connection_type, 'spdisplays_'), type: strip(d.spdisplays_display_type, 'spdisplays_'),
      main: yes(d.spdisplays_main),
    });
  });
  return section(rows, profiled ? [] : [PROFILER], profiled);
}

function storage(nvme: unknown, volumes: unknown, reveal: boolean, profiled: boolean): SpecSection {
  const drives = objs(volumes).map(v => obj(v.physical_drive)).filter(d => str(d.device_name));
  const protocol = (name: string | undefined) => str(drives.find(d => str(d.device_name) === name)?.protocol)?.toLowerCase();
  const disks = objs(nvme).flatMap(c => objs(c._items)).map(x => {
    const model = str(x.device_model) ?? str(x._name);
    return row(str(x.bsd_name) ?? model ?? 'nvme', 'disk', { device: str(x.bsd_name), kind: 'NVMe', model, serial: identifier(str(x.device_serial), reveal),
      sizeBytes: num(x.size_in_bytes), transport: protocol(model) ?? 'nvme', smartHealth: str(x.smart_status), firmware: str(x.device_revision), rotational: false });
  });
  const known = new Set(disks.map(d => d.values.model));
  const others = [...new Map(drives.filter(d => !known.has(str(d.device_name)!)).map(d => [str(d.device_name)!, d])).values()].map(d => {
    const medium = str(d.medium_type);
    return row(str(d.device_name)!, 'disk', { kind: medium === 'ssd' ? 'SSD' : medium === 'rotational' ? 'HDD' : medium, model: str(d.device_name),
      transport: str(d.protocol)?.toLowerCase(), smartHealth: str(d.smart_status), rotational: medium === 'rotational' ? true : medium === 'ssd' ? false : undefined,
      internal: yes(d.is_internal_disk) });
  });
  const found = nvme !== undefined || volumes !== undefined;
  return section([...disks, ...others], [...(found ? [] : [PROFILER]), 'unavailable: disk temperature, power-on hours and wear (smartctl is not used on macOS)'], found);
}

function network(services: unknown, wifi: unknown, ifaces: Map<string, DarwinInterface>, reveal: boolean): SpecSection {
  const cards = new Map(objs(wifi).flatMap(w => objs(w.spairport_airport_interfaces)).map(c => [str(c._name), c]));
  const fromProfiler = objs(services).filter(s => str(s.interface));
  const listed = fromProfiler.length ? fromProfiler.map(s => ({ id: str(s.interface)!, service: str(s._name), type: str(s.type), hardware: str(s.hardware) }))
    : [...ifaces.keys()].filter(id => /^en\d+$/.test(id)).map(id => ({ id, service: undefined, type: undefined, hardware: undefined }));
  const rows = [...new Map(listed.map(x => [x.id, x])).values()].map(({ id, service, type, hardware }) => {
    const i = ifaces.get(id), card = cards.get(id);
    const wireless = type === 'AirPort' || card !== undefined;
    return row(id, wireless ? 'Wi-Fi NIC' : !fromProfiler.length ? 'network interface' : hardware === 'Ethernet' && /^en\d+$/.test(id) ? 'NIC' : 'virtual interface', {
      model: str(card?.spairport_wireless_card_type), service, phyModes: str(card?.spairport_supported_phymodes),
      mac: identifier(i?.mac ?? str(card?.spairport_wireless_mac_address), reveal),
      state: i?.status === 'active' ? 'up' : i?.status === 'inactive' ? 'down' : i ? (i.flags.includes('UP') ? 'up' : 'down') : undefined,
      carrier: i?.status === undefined ? undefined : i.status === 'active', speedMbps: i?.speedMbps, duplex: i?.duplex,
    });
  });
  const notes = [...(fromProfiler.length ? [] : [PROFILER]), ...(ifaces.size ? [] : [unavailable('ifconfig')])];
  return section(rows, notes, fromProfiler.length > 0 || ifaces.size > 0);
}

const USB_SPEEDS: Record<string, number> = { low_speed: 1.5, full_speed: 12, high_speed: 480, super_speed: 5000, super_speed_plus: 10000,
  super_speed_plus_by2: 20000 };
function usb(legacy: unknown, host: unknown): SpecSection {
  const rows: SpecRow[] = [];
  const hex = (v: unknown) => /0x([\da-f]{1,4})/i.exec(str(v) ?? '')?.[1]?.toLowerCase().padStart(4, '0');
  const walk = (nodes: Obj[]) => {
    for (const n of nodes) {
      const vid = hex(n.vendor_id ?? n.USBDeviceKeyVendorID), pid = hex(n.product_id ?? n.USBDeviceKeyProductID);
      if (vid || pid) {
        const link = /^([\d.]+)\s*([MG])b\/s/i.exec(str(n.USBDeviceKeyLinkSpeed) ?? '');
        rows.push(row(str(n.location_id ?? n.USBDeviceKeyLocationID)?.split(/\s/)[0] ?? `usb-${rows.length + 1}`, 'USB device', {
          model: str(n.USBDeviceKeyProductName) ?? str(n._name),
          vendor: str(n.manufacturer ?? n.USBDeviceKeyManufacturerName) ?? text(/\((.*)\)/.exec(str(n.vendor_id) ?? '')?.[1]) ?? str(n.USBDeviceKeyVendorName),
          usbId: vid && pid ? `${vid}:${pid}` : undefined,
          speedMbps: link ? Number(link[1]) * (link[2]!.toUpperCase() === 'G' ? 1000 : 1) : USB_SPEEDS[str(n.device_speed) ?? ''],
        }));
      }
      walk(objs(n._items));
    }
  };
  walk([...objs(legacy), ...objs(host)]);
  const found = legacy !== undefined || host !== undefined;
  return section(rows, found ? [] : [PROFILER], found);
}

function battery(items: unknown, profiled: boolean): SpecSection {
  const all = objs(items), info = all.find(x => x._name === 'spbattery_information'), ac = all.find(x => x._name === 'sppower_ac_charger_information');
  const rows: SpecRow[] = [];
  if (info) {
    const charge = obj(info.sppower_battery_charge_info), health = obj(info.sppower_battery_health_info), model = obj(info.sppower_battery_model_info);
    const charging = yes(charge.sppower_battery_is_charging), full = yes(charge.sppower_battery_fully_charged), plugged = yes(ac?.sppower_battery_charger_connected);
    rows.push(row('battery', 'Battery', { vendor: str(model.sppower_battery_manufacturer), model: str(model.sppower_battery_device_name),
      status: full ? 'Full' : charging ? 'Charging' : plugged ? 'Not charging' : charging === false ? 'Discharging' : undefined,
      chargePct: num(charge.sppower_battery_state_of_charge), cycles: num(health.sppower_battery_cycle_count), health: str(health.sppower_battery_health),
      maxCapacityPct: num(/^(\d+)%?$/.exec(str(health.sppower_battery_health_maximum_capacity) ?? '')?.[1]) }));
  }
  if (ac) rows.push(row('ac', 'Mains', { online: yes(ac.sppower_battery_charger_connected), watts: num(ac.sppower_ac_charger_watts) }));
  return section(rows, profiled ? [] : [PROFILER], profiled);
}

export async function collectDarwinSpecs(d: DarwinSpecsDeps, node: string, reveal: boolean): Promise<Specs> {
  const [rawProfile, rawSysctl, rawPlatform, rawIfconfig] = await Promise.all([
    d.run([...DARWIN_SPECS_COMMANDS.profiler]), d.run([...DARWIN_SPECS_COMMANDS.sysctl]),
    d.run([...DARWIN_SPECS_COMMANDS.platform]), d.run([...DARWIN_SPECS_COMMANDS.ifconfig]),
  ]);
  let profile: Obj | undefined;
  try { profile = rawProfile === undefined ? undefined : obj(JSON.parse(rawProfile)); } catch { /* every profiler section notes it */ }
  const p = profile ?? {}, profiled = profile !== undefined;
  const k = parseSysctl(rawSysctl);
  const platform = parsePlist(rawPlatform ?? '');
  const expert = Array.isArray(platform) ? platform.find(isDict) : isDict(platform) ? platform : undefined;
  const serial = isDict(expert) ? str(expert.IOPlatformSerialNumber) : undefined;
  const one = (key: string) => objs(p[key])[0] ?? {};
  return { node, collectedAt: d.now(), sections: {
    system: system(one('SPHardwareDataType'), one('SPSoftwareDataType'), k, serial, reveal, profiled),
    cpu: cpu(one('SPHardwareDataType'), k),
    memory: memory(objs(p.SPMemoryDataType), k, reveal, profiled),
    gpu: gpu(p.SPDisplaysDataType, profiled),
    storage: storage(p.SPNVMeDataType, p.SPStorageDataType, reveal, profiled),
    network: network(p.SPNetworkDataType, p.SPAirPortDataType, parseIfconfig(rawIfconfig), reveal),
    pci: section([], ['unavailable: macOS exposes no PCI device inventory (no lspci)'], false),
    usb: usb(p.SPUSBDataType, p.SPUSBHostDataType),
    sensors: section([], ['unavailable: temperature, fan and power sensors need root (powermetrics)'], false),
    displays: displays(p.SPDisplaysDataType, profiled),
    battery: battery(p.SPPowerDataType, profiled),
  } };
}

export const specsDarwinPlugin = (deps: DarwinSpecsDeps, settings?: unknown) => {
  if (specsSettings(settings).inventory) throw new Error('specs takes no settings on macOS');
  return specsProcedures((node, reveal) => collectDarwinSpecs(deps, node, reveal));
};
