import { expect, test } from 'bun:test';
import { collectSpecs, type SpecsDeps } from '../plugins/specs/index.ts';
import bareA from './fixtures/specs/bare-metal-a.json';
import bareB from './fixtures/specs/bare-metal-b.json';
import guestA from './fixtures/specs/guest-a.json';
import guestB from './fixtures/specs/guest-b.json';
import spd from './fixtures/specs/spd.json';

const deps = (f: Record<string, string>): SpecsDeps => ({
  now: () => 1800000000000, list: async () => [], resolve: async () => undefined, binary: async () => undefined,
  read: async p => ({ '/sys/devices/cpu_core/cpus': f.cpuCore, '/sys/devices/cpu_atom/cpus': f.cpuAtom,
    '/sys/class/dmi/id/product_serial': 'SYSTEM-EXAMPLE' })[p],
  run: async argv => {
    const [tool, arg] = argv;
    return ({ 'systemd-detect-virt': f.virtualization, 'lscpu': arg === '-J' ? f.cpu : f.topology,
      lsblk: f.storage, dmidecode: f.dimensions, lspci: f.pci,
      'nvidia-smi': arg?.startsWith('--query') ? f.nv : 'CUDA Version: 13.0', dmesg: f.links })[tool!];
  },
  available: () => true,
});

// Each capture holds only the timing and part-number blocks; the rest of the EEPROM reads as zero.
function withSpd(d: SpecsDeps, captures: Record<string, Record<string, string>>): SpecsDeps {
  return { ...d,
    list: async dir => Object.keys(captures).filter(path => path.startsWith(`${dir}/`)).map(path => path.slice(dir.length + 1)),
    binary: async path => {
      const blocks = captures[path.replace(/\/eeprom$/, '')];
      if (!blocks) return undefined;
      const bytes = new Uint8Array(path.includes('spd5118') ? 1024 : 512);
      for (const [offset, hex] of Object.entries(blocks)) bytes.set(Buffer.from(hex, 'hex'), Number(offset));
      return bytes;
    },
  };
}

const installed = async (d: SpecsDeps) =>
  (await collectSpecs(d, 'server', false)).sections.memory!.rows.filter(r => r.values.present === true);

test('captured DDR5 SPD separates JEDEC, EXPO and configured speeds', async () => {
  const dimms = await installed(withSpd(deps(bareB), spd['bare-metal-b']));
  expect(dimms).toHaveLength(2);
  for (const { values } of dimms) {
    expect(values).toMatchObject({ jedecMTs: 4800, expo1MTs: 6000, configuredMTs: 6000 });
    expect(values).not.toHaveProperty('ratedMTs');
  }
});

test('captured DDR4 SPD matches each part number before reporting its JEDEC and XMP speeds', async () => {
  const dimms = await installed(withSpd(deps(bareA), spd['bare-metal-a']));
  expect(dimms.map(({ values }) => [values.jedecMTs, values.xmp1MTs, values.configuredMTs])).toEqual([
    [2667, 3200, 3200], [2133, 3200, 3200], [2133, 3200, 3200], [2133, 3200, 3200],
  ]);
});

test('missing SPD never promotes the SMBIOS speed to a DIMM rating', async () => {
  for (const [fixture, configured] of [[bareB, 6000], [bareA, 3200]] as const) {
    const dimms = await installed(deps(fixture));
    expect(dimms.length).toBeGreaterThan(0);
    for (const { values } of dimms) {
      expect(values.configuredMTs).toBe(configured);
      expect(values).not.toHaveProperty('ratedMTs');
      expect(values).not.toHaveProperty('jedecMTs');
    }
  }
});

test('real guest captures label their CPU and disks virtual without leaking identifiers', async () => {
  for (const guest of [guestA, guestB]) {
    const f = await collectSpecs(deps(guest), 'server', false);
    expect(f.sections.system?.rows[0]?.values.virtualization).toBe('kvm');
    expect(f.sections.cpu?.rows[0]?.values.threads).toBeUndefined();
    expect(f.sections.storage?.rows).toHaveLength(1);
    expect(f.sections.storage?.rows.every(r => r.values.kind === 'virtual')).toBe(true);
    expect(JSON.stringify(f)).not.toContain('SYSTEM-EXAMPLE');
    expect(JSON.stringify(f)).not.toContain('SERIAL000');
  }
  const revealed = await collectSpecs(deps(guestB), 'server', true);
  expect(revealed.sections.system?.rows[0]?.values.serial).toBe('SYSTEM-EXAMPLE');
});

test('bare-metal captures retain hybrid topology, real disks, link-down ATA ports, DIMM slots and NVIDIA inventory', async () => {
  const [a, b] = await Promise.all([collectSpecs(deps(bareA), 'server', false), collectSpecs(deps(bareB), 'workstation', false)]);
  expect(a.sections.cpu?.rows[0]?.values).toMatchObject({ pCores: 6, eCores: 4, threads: 16 });
  expect(a.sections.storage?.rows.filter(r => r.values.kind === 'HDD')).toHaveLength(2);
  expect(a.sections.storage?.rows.some(r => r.values.model === 'EXAMPLE NVME 1TB')).toBe(true);
  expect(a.sections.storage?.rows.some(r => r.id === 'ata7' && r.values.state === 'link down')).toBe(true);
  expect(b.sections.gpu?.rows.some(r => /4070 Ti/.test(String(r.values.model)) && Number(r.values.vramBytes) > 11.9 * 1024 ** 3)).toBe(true);
  expect(b.sections.memory?.rows.some(r => r.kind === 'dimm')).toBe(true);
});

test('the CPU row carries the package temperature where a CPU sensor exists', async () => {
  const sensor: Record<string, string> = { '/sys/class/hwmon/hwmon4/name': 'coretemp\n',
    '/sys/class/hwmon/hwmon4/temp1_input': '61000\n', '/sys/class/hwmon/hwmon4/temp1_label': 'Package id 0\n' };
  const base = deps(bareA);
  const result = await collectSpecs({ ...base, read: async p => sensor[p] ?? base.read(p),
    list: async dir => dir === '/sys/class/hwmon' ? ['hwmon4'] : dir === '/sys/class/hwmon/hwmon4' ? ['temp1_input', 'temp1_label'] : [] }, 'server', false);
  expect(result.sections.cpu?.rows[0]?.values.tempC).toBe(61);
  expect((await collectSpecs(base, 'server', false)).sections.cpu?.rows[0]?.values).not.toHaveProperty('tempC');
});
