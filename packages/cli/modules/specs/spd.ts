// Decode read-only SPD EEPROMs exposed by the Linux ee1004 / spd5118 drivers.
// DDR4 uses 125 ps medium and signed 1 ps fine timebases; DDR5 stores tCK in ps.
import type { SpecsDeps } from './index.ts';

type Spd = { type: 'DDR4' | 'DDR5'; part: string; speeds: Record<string, number> };
const signed = (byte: number) => (byte << 24) >> 24;
const u16 = (bytes: Uint8Array, offset: number) => bytes[offset]! | (bytes[offset + 1]! << 8);
const has = (bytes: Uint8Array, offset: number, ...magic: number[]) => magic.every((b, i) => bytes[offset + i] === b);

function crcValid(bytes: Uint8Array, start: number, end: number) {
  if (bytes.length < end + 2) return false;
  let crc = 0;
  for (const byte of bytes.subarray(start, end)) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
  }
  return crc === u16(bytes, end);
}

function rate(ps: number, min: number, max: number, step: number) {
  const transfers = 2_000_000 / ps;
  if (transfers < min - step / 2 || transfers > max + step / 2) return undefined;
  const nominal = Math.round(transfers / step) * step;
  // Use the nominal bin only where the encoded 1 ps resolution supports it.
  return Math.round(Math.abs(ps - 2_000_000 / nominal) <= 1 ? nominal : transfers);
}

function decode(bytes: Uint8Array): Spd | undefined {
  const type = bytes[2] === 0x0c ? 'DDR4' : bytes[2] === 0x12 ? 'DDR5' : undefined;
  const partStart = type === 'DDR4' ? 329 : 521;
  const partLength = type === 'DDR4' ? 20 : 30;
  if (!type || bytes.length < partStart + partLength || !crcValid(bytes, 0, type === 'DDR4' ? 126 : 510)) return;
  const part = String.fromCharCode(...bytes.subarray(partStart, partStart + partLength)).replace(/\0+$/, '').trim();
  if (!/^[\x20-\x7e]+$/.test(part)) return;
  const speeds: Record<string, number> = {};
  const set = (key: string, ps: number) => {
    const value = type === 'DDR4' ? rate(ps, 800, 6000, 400 / 3) : rate(ps, 1600, 10000, 200);
    if (value !== undefined) speeds[key] = value;
  };
  if (type === 'DDR4') {
    if ((bytes[17]! & 0x0f) === 0) set('jedecMTs', bytes[18]! * 125 + signed(bytes[125]!));
    // XMP 2.0: header at 0x180 followed by two 47-byte profile slots.
    if (has(bytes, 384, 0x0c, 0x4a) && bytes[387] === 0x20) {
      for (let slot = 0; slot < 2; slot++) {
        const start = 393 + slot * 47;
        if ((bytes[386]! & (1 << slot)) && bytes.length >= start + 47 && bytes[start + 3]) {
          set(`xmp${slot + 1}MTs`, bytes[start + 3]! * 125 + signed(bytes[start + 37]!));
        }
      }
    }
  } else {
    set('jedecMTs', u16(bytes, 20));
    const expo = has(bytes, 832, 0x45, 0x58, 0x50, 0x4f);
    // EXPO shares the third XMP slot. Never interpret it as both types.
    if (expo && bytes[836] === 0x10 && crcValid(bytes, 832, 958)) {
      for (let slot = 0; slot < 2; slot++) {
        if (bytes[837]! & (1 << (slot * 4))) set(`expo${slot + 1}MTs`, u16(bytes, 846 + slot * 40));
      }
    }
    if (has(bytes, 640, 0x0c, 0x4a, 0x30) && crcValid(bytes, 640, 702)) {
      for (let slot = 0; slot < (expo ? 2 : 3); slot++) {
        const start = 704 + slot * 64;
        if ((bytes[643]! & (1 << slot)) && crcValid(bytes, start, start + 62)) set(`xmp${slot + 1}MTs`, u16(bytes, start + 5));
      }
    }
  }
  return { type, part, speeds };
}

export async function collectSpd(d: Pick<SpecsDeps, 'list' | 'binary'>) {
  const groups = await Promise.all(['ee1004', 'spd5118'].map(async driver => {
    const dir = `/sys/bus/i2c/drivers/${driver}`;
    return Promise.all((await d.list(dir)).filter(id => /^\d+-00[\da-f]{2}$/.test(id)).map(async id => {
      const bytes = await d.binary(`${dir}/${id}/eeprom`);
      return bytes && decode(bytes);
    }));
  }));
  return groups.flat().filter((spd): spd is Spd => Boolean(spd));
}

export function spdSpeeds(spd: Spd[], type: string, part: string, dimms: number) {
  const matches = spd.filter(device => device.type === type && device.part === part);
  const first = matches[0];
  // SMBus order need not match SMBIOS slot order. Match only a complete group
  // and report only fields identical across otherwise indistinguishable DIMMs.
  if (!first || matches.length !== dimms) return {};
  return Object.fromEntries(Object.entries(first.speeds).filter(([key, value]) => matches.every(device => device.speeds[key] === value)));
}
