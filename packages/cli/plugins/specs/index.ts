// Plugin `specs`: hardware inventory of this machine from sysfs, /proc and standard tools (lscpu, dmidecode,
// lspci, lsusb, lsblk, guarded smartctl, nvidia-smi, ethtool, iw). Every source is optional: a missing tool
// leaves a note and marks its section incomplete instead of failing the inventory.
import { defineModule, type Schema } from "@hx-exec/sdk";
import { collectHardware, type DiskInventory } from '../disk/hardware.ts';
import { cpuTemperature } from '../health/cpu-temp.ts';
import { realSpecsDeps } from './io.ts';
import { collectSpd, spdSpeeds } from './spd.ts';
import { revealSpecsDescription, sectionSpecsDescription, SPECS_SECTIONS, type Specs, type SpecRow, type SpecSection, type SpecsSectionName,
  type SpecValue } from './wire.ts';

export interface SpecsDeps {
  now(): number;
  run(argv: string[]): Promise<string | undefined>;
  available(tool: string): boolean;
  read(path: string): Promise<string | undefined>;
  binary(path: string): Promise<Uint8Array | undefined>;
  list(path: string): Promise<string[]>;
  resolve(path: string): Promise<string | undefined>;
  inventory?(node: string): DiskInventory;
}
export const text = (value: string | undefined) => {
  const v = value?.trim();
  return v && !/^(?:not specified|none|unknown|n\/a|\[n\/a\]|default string|to be filled by o\.e\.m\.|not supported)$/i.test(v) ? v : undefined;
};
const number = (value: string | undefined) => /^-?\d+(?:\.\d+)?\b/.test(value ?? '') ? Number.parseFloat(value!) : undefined;
export const row = (id: string, kind: string, values: Record<string, SpecValue | undefined>): SpecRow => ({ id, kind,
  values: Object.fromEntries(Object.entries(values).filter((entry): entry is [string, SpecValue] => entry[1] !== undefined)) });
const fields = (data?: string) => Object.fromEntries((data ?? '').split('\n').flatMap(line => {
  const m = /^\s*([^:]+):\s*(.+)$/.exec(line); return m ? [[m[1]!.trim(), m[2]!.trim()]] : [];
}));
export const section = (rows: SpecRow[], notes: string[] = [], complete = true): SpecSection => ({ rows, notes, complete });
const unavailable = (d: SpecsDeps, tool: string) => `unavailable: ${tool} ${d.available(tool) ? 'did not return data' : 'missing'}`;
const parts = async (d: SpecsDeps, base: string, keys: Record<string, string>) => Object.fromEntries(await Promise.all(
  Object.entries(keys).map(async ([key, file]) => [key, text(await d.read(`${base}/${file}`))])));
export const identifier = (value: string | undefined, reveal: boolean) => value ? reveal ? value : '[redacted]' : undefined;

async function system(d: SpecsDeps, virt: string | undefined, reveal: boolean) {
  const [values, serial, release, kernel, secure, efivar] = await Promise.all([
    parts(d, '/sys/class/dmi/id', { vendor: 'sys_vendor', product: 'product_name', boardVendor: 'board_vendor', boardModel: 'board_name',
      chassisVendor: 'chassis_vendor', chassisType: 'chassis_type', biosVendor: 'bios_vendor', biosVersion: 'bios_version', biosDate: 'bios_date' }),
    d.read('/sys/class/dmi/id/product_serial'), d.read('/etc/os-release'), d.read('/proc/sys/kernel/osrelease'), d.run(['mokutil', '--sb-state']),
    d.binary('/sys/firmware/efi/efivars/SecureBoot-8be4df61-93ca-11d2-aa0d-00e098032b8c'),
  ]);
  const efi = /SecureBoot (enabled|disabled)/i.exec(secure ?? '')?.[1]?.toLowerCase();
  const os = /^PRETTY_NAME=(.*)$/m.exec(release ?? '')?.[1]?.replace(/^"|"$/g, '');
  const chassis = ['Other', 'Unknown', 'Desktop', 'Low profile desktop', 'Pizza box', 'Mini tower', 'Tower', 'Portable', 'Laptop', 'Notebook'];
  return section([row('system', 'system', { ...values, chassisType: chassis[(number(values.chassisType) ?? 0) - 1] ?? values.chassisType,
    serial: identifier(text(serial), reveal), os, kernel: text(kernel), virtualization: virt ?? 'unknown',
    hypervisor: virt === 'kvm' ? 'KVM/QEMU' : virt === 'none' ? undefined : virt,
    secureBoot: efivar?.[4] === 1 ? 'enabled' : efivar?.[4] === 0 ? 'disabled' : efi ?? (/EFI variables are not supported/i.test(secure ?? '') ? 'unavailable: no EFI variables' : 'unavailable'),
  })], virt ? [] : [unavailable(d, 'systemd-detect-virt')]);
}
function cpuSet(raw: string | undefined) {
  const found = new Set<number>();
  for (const field of raw?.trim().split(',') ?? []) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(field);
    if (!m) continue;
    const start = Number(m[1]), end = Number(m[2] ?? start);
    if (end > 65535) continue;
    for (let i = start; i <= end; i++) found.add(i);
  }
  return found;
}
async function cpu(d: SpecsDeps, physical: boolean) {
  const prefix = '/sys/devices/system/cpu/cpufreq';
  const [raw, topo, cores, atoms, info, policies, temperature] = await Promise.all([
    d.run(['lscpu', '-J']), physical ? d.run(['lscpu', '-p=CPU,SOCKET,CORE']) : undefined,
    d.read('/sys/devices/cpu_core/cpus'), d.read('/sys/devices/cpu_atom/cpus'), d.read('/proc/cpuinfo'), d.list(prefix),
    cpuTemperature(d),
  ]);
  let attrs: Record<string, string | undefined> = {};
  try { const l = JSON.parse(raw ?? 'null') as { lscpu: { field: string; data: string }[] }; attrs = Object.fromEntries(l.lscpu.map(x => [x.field.replace(/:$/, ''), x.data])); } catch { /* /proc fallback */ }
  const counters = fields((info ?? '').split('\n\n', 1)[0]);
  const p = cpuSet(cores), e = cpuSet(atoms);
  const topology = (topo ?? '').split('\n').map(l => /^(\d+),(\d+),(\d+)$/.exec(l)).filter(x => x !== null);
  const unique = (pred: (cpu: number) => boolean) => new Set(topology.filter(x => pred(Number(x[1]))).map(x => `${x[2]}:${x[3]}`)).size;
  const frequencies = await Promise.all(policies.filter(p => /^policy\d+$/.test(p)).map(async p => ({ p, ...(await parts(d, `${prefix}/${p}`, {
    baseKHz: 'base_frequency', maxKHz: 'cpuinfo_max_freq', governor: 'scaling_governor', cpus: 'affected_cpus',
  })) })));
  const speeds = (key: 'baseKHz' | 'maxKHz') => frequencies.flatMap(f => { const v = number(f[key]); return v === undefined ? [] : [v / 1000]; });
  const base = speeds('baseKHz'), max = speeds('maxKHz');
  const overview = row('cpu', physical ? 'processor' : 'guest CPU view', {
    model: text(attrs['Model name'] ?? counters['model name']), architecture: attrs.Architecture,
    sockets: physical ? number(attrs['Socket(s)']) : undefined,
    cores: physical ? unique(() => true) || undefined : undefined,
    pCores: physical && p.size && topology.length ? unique(n => p.has(n)) : undefined,
    eCores: physical && e.size && topology.length ? unique(n => e.has(n)) : undefined,
    threads: physical ? number(attrs['CPU(s)']) : undefined,
    vcpus: physical ? undefined : number(attrs['CPU(s)']) ?? ((info ?? '').match(/^processor\s*:/gm)?.length || undefined),
    minBaseMHz: base.length ? Math.min(...base) : undefined, maxBaseMHz: base.length ? Math.max(...base) : undefined,
    maxMHz: max.length ? Math.max(...max) : number(attrs['CPU max MHz']),
    l1dCache: attrs['L1d cache'], l1iCache: attrs['L1i cache'], l2Cache: attrs['L2 cache'], l3Cache: attrs['L3 cache'],
    virtualizationFlags: (counters.flags ?? attrs.Flags ?? '').split(/\s+/).filter(x => ['vmx', 'svm', 'ept', 'npt', 'vpid', 'hypervisor'].includes(x)),
    microcode: attrs['Microcode version'] ?? counters.microcode,
    governor: [...new Set(frequencies.flatMap(f => f.governor ? [f.governor] : []))],
    tempC: temperature?.tempC,
  });
  return section([overview], raw ? [] : [unavailable(d, 'lscpu')], Boolean(raw || info));
}

async function memory(d: SpecsDeps, physical: boolean, reveal: boolean) {
  const [info, raw, spd] = await Promise.all([d.read('/proc/meminfo'), physical ? d.run(['dmidecode', '-t', '17']) : undefined,
    physical ? collectSpd(d) : []]);
  const usableKiB = number(fields(info).MemTotal);
  const usableBytes = usableKiB === undefined ? undefined : usableKiB * 1024;
  const modules = (raw ?? '').split(/^Memory Device\s*$/m).slice(1).map((chunk, index) => {
    const f = fields(chunk), size = /^(\d+)\s+([KMGT])i?B$/i.exec(f.Size ?? '');
    const sizeBytes = size ? Number(size[1]) * 1024 ** ('KMGT'.indexOf(size[2]!.toUpperCase()) + 1) : undefined;
    const bits = number(f['Total Width']), dataBits = number(f['Data Width']);
    return row(`${f.Locator ?? 'slot'}${f['Bank Locator'] ? ` / ${f['Bank Locator']}` : ''}${!f.Locator ? ` ${index + 1}` : ''}`, 'dimm', {
      present: sizeBytes !== undefined ? true : /no module installed/i.test(f.Size ?? '') ? false : undefined,
      sizeBytes, type: text(f.Type), configuredMTs: number(f['Configured Memory Speed'] ?? f['Configured Clock Speed']),
      vendor: text(f.Manufacturer), part: text(f['Part Number']), serial: identifier(text(f['Serial Number']), reveal), rank: number(f.Rank),
      ecc: bits !== undefined && dataBits !== undefined ? bits > dataBits : undefined,
    });
  });
  const counts = new Map<string, number>();
  for (const { values } of modules) {
    if (values.present === true && typeof values.type === 'string' && typeof values.part === 'string') {
      const key = `${values.type}:${values.part}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  for (const { values } of modules) {
    if (values.present === true && typeof values.type === 'string' && typeof values.part === 'string') {
      Object.assign(values, spdSpeeds(spd, values.type, values.part, counts.get(`${values.type}:${values.part}`)!));
    }
  }
  const installed = modules.reduce((sum, s) => sum + Number(s.values.sizeBytes ?? 0), 0);
  return section([row('memory', physical ? 'physical memory' : 'guest memory', { installedBytes: installed || undefined, usableBytes,
    slots: modules.length || undefined }), ...modules], physical && !raw ? [unavailable(d, 'dmidecode')] : [], !physical || !!raw);
}

type Pci = { id: string; classCode: string; vendor: string; model: string; className: string; driver?: string };
async function pci(d: SpecsDeps): Promise<{ entries: Pci[]; hasInventory: boolean; named: boolean }> {
  const raw = await d.run(['lspci', '-Dnnmm']);
  const names = new Map((raw ?? '').split('\n').flatMap(l => {
    const m = /^(\S+) "([^"]*)" "([^"]*)" "([^"]*)"/.exec(l);
    return m ? [[m[1]!, { className: m[2]!, vendor: m[3]!, model: m[4]! }] as const] : [];
  }));
  const root = '/sys/bus/pci/devices';
  const ids = await d.list(root);
  const entries = await Promise.all([...new Set([...ids, ...names.keys()])].filter(id => /^[\da-f]{4}:[\da-f]{2}:[\da-f]{2}\.[0-7]$/i.test(id)).sort().map(async id => {
    const [attrs, driver] = await Promise.all([parts(d, `${root}/${id}`, { classCode: 'class', vendor: 'vendor', model: 'device' }), d.resolve(`${root}/${id}/driver`)]);
    const labels = names.get(id);
    return { id, classCode: attrs.classCode?.slice(2, 6) ?? /\[([a-f\d]{4})\]$/.exec(labels?.className ?? '')?.[1] ?? '',
      vendor: labels?.vendor ?? attrs.vendor ?? 'unknown', model: labels?.model ?? attrs.model ?? 'unknown', className: labels?.className ?? attrs.classCode ?? 'unknown',
      driver: driver?.split('/').pop() };
  }));
  return { entries, hasInventory: !!raw || ids.length > 0, named: !!raw };
}
async function gpu(d: SpecsDeps, bus: Awaited<ReturnType<typeof pci>>, physical: boolean) {
  const [raw, header] = d.available('nvidia-smi') ? await Promise.all([
    d.run(['nvidia-smi', '--query-gpu=name,pci.bus_id,memory.total,driver_version,pcie.link.gen.current,pcie.link.gen.max,pcie.link.width.current,pcie.link.width.max,power.limit,vbios_version', '--format=csv,noheader,nounits']),
    d.run(['nvidia-smi']),
  ]) : [];
  const cuda = /CUDA Version:\s*([\d.]+)/.exec(header ?? '')?.[1];
  const list = new Map(bus.entries.filter(x => /^03/.test(x.classCode)).map(x => [x.id, row(x.id, physical ? 'GPU' : 'guest-visible GPU', {
    model: x.model, vendor: x.vendor, driver: x.driver, class: x.className,
  })]));
  for (const line of (raw ?? '').split('\n')) {
    const [model, address, vram, driverVersion, pg, mg, pw, mw, power, vbios] = line.split(',').map(s => s.trim());
    const id = address?.toLowerCase().replace(/^0000([0-9a-f]{4}:)/, '$1');
    if (!id || !/^[\da-f]{4}:[\da-f]{2}:[\da-f]{2}\.[0-7]$/.test(id)) continue;
    const miB = number(vram);
    list.set(id, row(id, physical ? 'GPU' : 'guest-visible GPU', { ...list.get(id)?.values, model,
      vramBytes: miB === undefined ? undefined : miB * 1024 ** 2, driverVersion, cudaMaxVersion: cuda,
      pcieGen: number(pg), pcieMaxGen: number(mg), pcieWidth: number(pw), pcieMaxWidth: number(mw), powerLimitW: number(power), vbios: text(vbios),
    }));
  }
  const nvidia = bus.entries.some(x => /^03/.test(x.classCode) && /NVIDIA|10de/i.test(x.vendor));
  return section([...list.values()], [ ...(!bus.named ? [unavailable(d, 'lspci')] : []), ...(nvidia && !raw ? [unavailable(d, 'nvidia-smi')] : []) ], bus.hasInventory);
}

async function storage(d: SpecsDeps, node: string, physical: boolean, reveal: boolean) {
  const cache = new Map<string, Promise<string | undefined>>();
  const run = (argv: string[]) => {
    const key = JSON.stringify(argv);
    if (!cache.has(key)) cache.set(key, d.run(argv));
    return cache.get(key)!;
  };
  const [hw, ataLinks, pciSlots, log] = await Promise.all([
    collectHardware({ run, read: d.read, resolve: d.resolve, inventory: d.inventory }, node, physical, { bareMetal: physical, reveal }),
    d.list('/sys/class/ata_link'), d.list('/sys/bus/pci/slots'), physical ? run(['dmesg']) : undefined,
  ]);
  const ataState = new Map<string, string>();
  for (const m of (log ?? '').matchAll(/\b(ata\d+): SATA link (up|down)\b/g)) ataState.set(m[1]!, `link ${m[2]}`);
  for (const link of ataLinks.filter(x => /^link\d+$/.test(x))) {
    const p = `/sys/class/ata_link/${link}`;
    const [dir, bitrate] = await Promise.all([d.resolve(p), d.read(`${p}/sata_spd`)]);
    const id = /\/(ata\d+)\//.exec(dir ?? '')?.[1];
    if (!id) continue;
    if (/Gbps/.test(bitrate ?? '')) ataState.set(id, `link up · ${bitrate!.trim()}`);
    else if (!ataState.has(id)) ataState.set(id, 'link speed unavailable');
  }
  const expected = new Map(hw.absentDisks.map(x => [x.bus, x]));
  for (const x of expected.values()) if (!ataState.has(x.bus)) ataState.set(x.bus, x.link === 'unknown' ? 'link state unavailable' : `link ${x.link}`);
  const ports: SpecRow[] = physical ? [...ataState].sort(([a],[b]) => a.localeCompare(b, 'en', { numeric: true })).map(([id, state]) =>
    row(id, 'ATA port', { state, expectedModel: expected.get(id)?.name, expectedState: expected.get(id)?.state })) : [];
  // PCI hotplug slots may expose link status without an enumerated NVMe controller. Do not invent NVMe ports for generic slots.
  const nvme = physical ? (await d.list('/sys/class/nvme')).filter(x => /^nvme\d+$/.test(x)) : [];
  const nvmeRows = await Promise.all(nvme.map(async id => {
    const path = `/sys/class/nvme/${id}`;
    const [state, link] = await Promise.all([d.read(`${path}/state`), parts(d, `${path}/device`, {
      linkSpeed: 'current_link_speed', linkWidth: 'current_link_width', maxLinkSpeed: 'max_link_speed', maxLinkWidth: 'max_link_width',
    })]);
    return row(id, 'NVMe link', { state: text(state), ...link });
  }));
  const slots = physical ? await Promise.all(pciSlots.map(async id => ({ id, ...await parts(d, `/sys/bus/pci/slots/${id}`, { address: 'address', adapter: 'adapter', power: 'power' }) }))) : [];
  const devices = hw.physicalDisks.map(({ device, type, zfsMembership, location, model, serial, sizeBytes, transport, power, smartHealth, tempC, powerOnHours, wearPct, firmware, rotational }) => row(location ?? device, 'disk', {
    device, kind: type, model, serial, sizeBytes, transport, power, smartHealth, tempC, powerOnHours, wearPct, firmware, rotational, zfsMembership,
  }));
  const notes = hw.warnings.length ? [unavailable(d, 'lsblk')] : [];
  if (physical && devices.some(x => x.values.kind !== 'RAID') && !d.available('smartctl')) notes.push(unavailable(d, 'smartctl'));
  if (physical && !d.available('zpool')) notes.push(unavailable(d, 'zpool'));
  if (physical) notes.push('Unpopulated M.2/NVMe sockets are not enumerated unless the platform exposes a slot; untyped slots are shown as PCI slots.');
  return section([...devices, ...ports, ...nvmeRows, ...slots.map(({ id, ...values }) => row(id, 'PCI slot', values))], notes, hw.warnings.length === 0);
}


async function network(d: SpecsDeps, bus: Awaited<ReturnType<typeof pci>>, physical: boolean, reveal: boolean) {
  const base = '/sys/class/net';
  const ifaces = await d.list(base);
  const ports = await Promise.all(ifaces.filter(s => /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(s) && s !== 'lo').map(async id => {
    const path = `${base}/${id}`;
    const [device, phy, vals, ethtool, ethtoolDriver] = await Promise.all([d.resolve(`${path}/device`), d.resolve(`${path}/phy80211`),
      parts(d, path, { speed: 'speed', duplex: 'duplex', state: 'operstate', mac: 'address', link: 'carrier' }),
      d.run(['ethtool', id]), d.run(['ethtool', '-i', id]),
    ]);
    const pciId = device?.split('/').reverse().find(x => bus.entries.some(p => p.id === x));
    const chip = bus.entries.find(p => p.id === pciId);
    const [driverPath, usbProduct, usbVendor] = device ? await Promise.all([
      d.resolve(`${path}/device/driver`), d.read(`${path}/device/../product`), d.read(`${path}/device/../manufacturer`),
    ]) : [];
    const [capability, wowlan] = phy ? await Promise.all([
      d.run(['iw', 'phy', phy.split('/').pop()!, 'info']), d.run(['iw', 'phy', phy.split('/').pop()!, 'wowlan', 'show']),
    ]) : [];
    const speed = number(vals.speed) ?? number(fields(ethtool).Speed);
    const supported = capability === undefined ? undefined : /WoWLAN support:/i.test(capability);
    return row(id, phy ? 'Wi-Fi NIC' : device ? physical ? 'NIC' : 'guest-visible NIC' : 'virtual interface', {
      model: chip?.model ?? text(usbProduct), vendor: chip?.vendor ?? text(usbVendor),
      pci: pciId, driver: fields(ethtoolDriver).driver ?? chip?.driver ?? driverPath?.split('/').pop(),
      mac: identifier(vals.mac, reveal), state: vals.state, carrier: vals.link === undefined ? undefined : vals.link === '1',
      speedMbps: speed && speed > 0 ? speed : undefined, duplex: vals.duplex ?? text(fields(ethtool).Duplex),
      wowlanSupported: supported, wowlanMagicPacket: capability === undefined ? undefined : /wake up on magic packet/i.test(capability),
      wowlanEnabled: wowlan === undefined ? undefined : !/disabled/i.test(wowlan),
    });
  }));
  return section(ports, [...(!d.available('ethtool') ? [unavailable(d, 'ethtool')] : []),
    ...(ports.some(p => p.kind === 'Wi-Fi NIC' && p.values.wowlanSupported === undefined) ? [unavailable(d, 'iw')] : [])], ifaces.length > 0);
}
async function usb(d: SpecsDeps) {
  const raw = await d.run(['lsusb']);
  const lines = (raw ?? '').split('\n').flatMap(l => {
    const m = /^Bus (\d+) Device (\d+): ID ([a-f0-9:]+)\s*(.*)$/i.exec(l);
    return m ? [{ bus: Number(m[1]), device: Number(m[2]), usbId: m[3]!, model: m[4] }] : [];
  });
  const root = '/sys/bus/usb/devices';
  const ids = (await d.list(root)).filter(id => /^(?:usb\d+|\d+-\d+(?:\.\d+)*)$/.test(id));
  const devices = await Promise.all(ids.map(async id => {
    const vals = await parts(d, `${root}/${id}`, { product: 'product', vendor: 'manufacturer', vid: 'idVendor', pid: 'idProduct',
      bus: 'busnum', device: 'devnum', speed: 'speed', deviceClass: 'bDeviceClass' });
    const { bus, device, vid, pid, speed, product, ...rest } = vals;
    const match = lines.find(x => x.bus === number(bus) && x.device === number(device));
    return row(id, 'USB device', { ...rest, model: product ?? match?.model, usbId: vid && pid ? `${vid}:${pid}` : match?.usbId,
      speedMbps: number(speed) });
  }));
  return section(devices.length ? devices : lines.map((l, i) => row(`usb-${i + 1}`, 'USB device', l)), raw === undefined ? [unavailable(d, 'lsusb')] : [], raw !== undefined || ids.length > 0);
}

async function sensors(d: SpecsDeps) {
  const hwmon = '/sys/class/hwmon';
  const list = await d.list(hwmon);
  const chips = await Promise.all(list.map(async id => {
    const dir = `${hwmon}/${id}`;
    const [name, files] = await Promise.all([d.read(`${dir}/name`), d.list(dir)]);
    return Promise.all(files.filter(x => /^(?:temp|fan|power|curr|in|energy)\d+_input$/.test(x)).map(async file => {
      const stem = file.slice(0, -6);
      const [input, label] = await Promise.all([d.read(`${dir}/${file}`), d.read(`${dir}/${stem}_label`)]);
      const val = number(input?.trim());
      const unit = stem.startsWith('temp') ? 'tempC' : stem.startsWith('fan') ? 'rpm' : stem.startsWith('power') ? 'watts'
        : stem.startsWith('in') ? 'volts' : stem.startsWith('curr') ? 'amps' : 'joules';
      const scale = ['tempC', 'volts', 'amps'].includes(unit) ? 1000 : ['watts', 'joules'].includes(unit) ? 1e6 : 1;
      return row(`${id}/${stem}`, `${text(name) ?? 'hwmon'} sensor`, { label: text(label) ?? stem, [unit]: val === undefined ? undefined : val / scale });
    }));
  }));
  return section(chips.flat(), chips.flat().length ? [] : ['unavailable: no exposed hwmon temperature, fan or PSU channels']);
}
async function battery(d: SpecsDeps) {
  const base = '/sys/class/power_supply';
  const supplies = await d.list(base);
  const rows = await Promise.all(supplies.map(async id => {
    const dir = `${base}/${id}`;
    const type = text(await d.read(`${dir}/type`));
    if (type !== 'Battery' && type !== 'Mains' && type !== 'UPS') return [];
    const { capacity, cycle, design, full, now, online, ...attrs } = await parts(d, dir, {
      vendor: 'manufacturer', model: 'model_name', technology: 'technology', status: 'status', capacity: 'capacity',
      cycle: 'cycle_count', design: 'energy_full_design', full: 'energy_full', now: 'energy_now', online: 'online',
    });
    const wh = (s?: string) => { const n = number(s); return n === undefined ? undefined : n / 1e6; };
    return [row(id, type, { ...attrs, chargePct: number(capacity), cycles: number(cycle), designWh: wh(design), fullWh: wh(full), nowWh: wh(now),
      online: online === undefined ? undefined : online === '1' })];
  }));
  return section(rows.flat());
}
function edid(data: Uint8Array) {
  if (data.length < 128 || ![0, 255, 255, 255, 255, 255, 255, 0].every((v, i) => data[i] === v) ||
    (data.slice(0, 128).reduce((a,b) => a+b, 0) % 256) !== 0) return {};
  const m = (data[8]! << 8) | data[9]!;
  const vendor = [10, 5, 0].map(shift => String.fromCharCode(64 + ((m >> shift) & 31))).join('');
  const product = (data[11]! << 8 | data[10]!).toString(16).padStart(4, '0');
  let model: string | undefined, resolution: string | undefined, refreshHz: number | undefined;
  for (let offset = 54; offset <= 108; offset += 18) {
    const b = data.slice(offset, offset + 18);
    const clock = (b[0]! | (b[1]! << 8)) * 10000;
    if (!clock && b[3] === 0xfc) model = text(new TextDecoder().decode(b.slice(5)).split(/[\n\0]/, 1)[0]);
    if (!clock || resolution) continue;
    const width = b[2]! | ((b[4]! & 0xf0) << 4), hblank = b[3]! | ((b[4]! & 0x0f) << 8);
    const height = b[5]! | ((b[7]! & 0xf0) << 4), vblank = b[6]! | ((b[7]! & 0x0f) << 8);
    if (!width || !height) continue;
    resolution = `${width}×${height}`;
    refreshHz = Math.round(clock / ((width + hblank) * (height + vblank)) * 100) / 100;
  }
  return { vendor, model: model ?? `${vendor} ${product}`, preferredResolution: resolution, preferredRefreshHz: refreshHz };
}
async function displays(d: SpecsDeps) {
  const base = '/sys/class/drm';
  const connectors = (await d.list(base)).filter(x => /^card\d+-/.test(x));
  const rows = await Promise.all(connectors.map(async id => {
    const path = `${base}/${id}`;
    if ((await d.read(`${path}/status`))?.trim() !== 'connected') return [];
    const [data, modes] = await Promise.all([d.binary(`${path}/edid`), d.read(`${path}/modes`)]);
    return [row(id, 'connected display', { ...(data ? edid(data) : {}), resolutions: [...new Set(modes?.trim().split('\n').filter(Boolean) ?? [])] })];
  }));
  return section(rows.flat(), rows.flat().some(r => !r.values.model) ? ['unavailable: readable display EDID'] : []);
}

export async function collectSpecs(d: SpecsDeps, node: string, reveal: boolean): Promise<Specs> {
  const virt = (await d.run(['systemd-detect-virt']))?.trim() || undefined;
  const physical = virt === 'none';
  const bus = pci(d);
  const [s, c, m, g, st, n, p, u, se, di, b] = await Promise.all([
    system(d, virt, reveal), cpu(d, physical), memory(d, physical, reveal), bus.then(p => gpu(d, p, physical)),
    storage(d, node, physical, reveal), bus.then(p => network(d, p, physical, reveal)), bus,
    usb(d), sensors(d), displays(d), battery(d),
  ]);
  return { node, collectedAt: d.now(), sections: { system: s, cpu: c, memory: m, gpu: g, storage: st, network: n,
    pci: section(p.entries.map(({ id, ...values }) => row(id, physical ? 'PCI device' : 'guest-visible PCI device', values)),
      p.named ? [] : [unavailable(d, 'lspci')], p.hasInventory), usb: u, sensors: se, displays: di, battery: b } };
}

const str = { type: 'string' } as const;
const list = (items: Schema) => ({ type: 'array', items } as const);
const specValue = { anyOf: [str, { type: 'number' }, { type: 'boolean' }, list(str)] } as const;
const specRow = { type: 'object', required: ['id', 'kind', 'values'], additionalProperties: false,
  properties: { id: str, kind: str, values: { type: 'object', additionalProperties: specValue } } } as const;
const specSection = { type: 'object', required: ['rows', 'notes', 'complete'], additionalProperties: false,
  properties: { rows: list(specRow), notes: list(str), complete: { type: 'boolean' } } } as const;
/** The 200 body of `specs.collect`. Fixed: it never depends on deps or settings. */
export const specsResponse = {
  type: 'object',
  required: ['node', 'collectedAt', 'sections'],
  additionalProperties: false,
  properties: {
    node: str,
    collectedAt: { type: 'number', 'x-hx-format': 'epoch-ms' },
    sections: { type: 'object', additionalProperties: false, properties: Object.fromEntries(SPECS_SECTIONS.map(name => [name, specSection])) },
  },
} as const;

const badRequest = (error: string) => Response.json({ error }, { status: 400 });
const isSection = (name: string): name is SpecsSectionName => (SPECS_SECTIONS as readonly string[]).includes(name);

/** The specs procedures around one way to collect the inventory; the wire is the same on every platform. */
export const specsProcedures = (collect: (node: string, reveal: boolean) => Promise<Specs>) => defineModule('specs', [
  {
    action: 'collect',
    summary: 'Hardware inventory of this machine',
    method: 'GET',
    path: '/specs',
    hx: { readOnly: true, scope: 'read' },
    query: {
      reveal: { type: 'boolean', description: revealSpecsDescription },
      section: { type: 'string', enum: [...SPECS_SECTIONS], description: sectionSpecsDescription },
    },
    response: specsResponse,
    handler: async ({ url, node }): Promise<Response> => {
      const reveal = url.searchParams.getAll('reveal');
      if (reveal.length > 1 || reveal.length && reveal[0] !== 'true' && reveal[0] !== 'false') return badRequest('reveal must be true or false, once');
      const only = url.searchParams.getAll('section');
      if (only.length > 1) return badRequest('section may be given once');
      if (only.length && !isSection(only[0]!)) return badRequest(`Unknown section; one of: ${SPECS_SECTIONS.join(', ')}`);
      const specs = await collect(node, reveal[0] === 'true');
      const name = only[0] as SpecsSectionName | undefined;
      const body: Specs = name ? { ...specs, sections: specs.sections[name] ? { [name]: specs.sections[name] } : {} } : specs;
      return Response.json(body, { headers: { 'cache-control': 'private, no-store' } });
    },
  },
]);

export const specsPlugin = (deps: SpecsDeps) => specsProcedures((node, reveal) => collectSpecs(deps, node, reveal));

export interface SpecsSettings {
  /** node -> expected SATA ports, to report disks that are missing (Linux). The disk plugin's setting. */
  inventory?: Record<string, DiskInventory>;
}

/** The specs plugin's settings: `inventory` or nothing. */
export function specsSettings(value: unknown): SpecsSettings {
  if (value === undefined) return {};
  const object = (v: unknown): v is object => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!object(value) || Object.keys(value).some(key => key !== 'inventory')) throw new Error('specs takes only "inventory"');
  const { inventory } = value as SpecsSettings;
  if (inventory !== undefined && !object(inventory)) throw new Error('inventory: expected node -> ports');
  return inventory === undefined ? {} : { inventory };
}

/** Loading this file by path (`{"modules": [".../specs/index.ts"]}`) serves the plugin on the real machine. */
export const procedures = specsPlugin(realSpecsDeps());
