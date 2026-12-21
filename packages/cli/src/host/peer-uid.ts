// Which local account owns the client end of a TCP connection that comes from this machine itself. tailscaled's
// whois names the node, not the OS account, so a call from the node's own address could come from any account on
// it; the gate asks this before it treats such a caller as the node owner. No maintained package answers it, so it
// is read where the OS publishes it: /proc/net/tcp{,6} on Linux, lsof on macOS. Anything unclear is "unknown",
// and the gate treats unknown as not trusted.
import { readFile } from "node:fs/promises";
import { endianness } from "node:os";
import { spawnCommand, type CommandRun } from "./localapi.ts";

export type PeerUid = (address: string, port: number) => Promise<number | undefined>;

/** The 16 bytes of an IPv6 address, or the IPv4-mapped form of an IPv4 one; undefined when it is neither. */
export function ipBytes(address: string): Uint8Array | undefined {
  let ip = address.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const out = new Uint8Array(16);
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip.replace(/^::ffff:/i, ""));
  if (v4) {
    const octets = v4.slice(1).map(Number);
    if (octets.some(o => o > 255)) return undefined;
    out.set([0xff, 0xff, ...octets], 10);
    return out;
  }
  if (!/^[0-9a-f:]+$/i.test(ip) || ip.split("::").length > 2) return undefined;
  const [head, tail] = ip.includes("::") ? ip.split("::") : [ip, undefined];
  const words = (s: string | undefined) => (s ? s.split(":") : []);
  const front = words(head), back = words(tail);
  const groups = tail === undefined ? front : [...front, ...Array(8 - front.length - back.length).fill("0"), ...back];
  if (groups.length !== 8 || groups.some(g => !/^[0-9a-f]{1,4}$/i.test(g))) return undefined;
  groups.forEach((g, i) => { const n = parseInt(g, 16); out[2 * i] = n >> 8; out[2 * i + 1] = n & 0xff; });
  return out;
}

const same = (a: Uint8Array, b: Uint8Array) => a.every((x, i) => x === b[i]);

/** The address bytes of a /proc/net/tcp{,6} field: 32-bit words the kernel prints in host byte order. */
function procAddress(hex: string, littleEndian: boolean): Uint8Array | undefined {
  const raw = new Uint8Array(hex.length / 2);
  const view = new DataView(raw.buffer);
  for (let i = 0; i < hex.length / 8; i++) view.setUint32(i * 4, parseInt(hex.slice(i * 8, i * 8 + 8), 16), littleEndian);
  if (raw.length === 4) return ipBytes([...raw].join("."));
  return raw.length === 16 ? raw : undefined;
}

/** The UID column of the ESTABLISHED socket whose local end is `address:port`, from /proc/net/tcp{,6} text. */
export function uidFromProcNet(tables: readonly string[], address: string, port: number, littleEndian = endianness() === "LE"): number | undefined {
  const want = ipBytes(address);
  if (!want) return undefined;
  for (const table of tables) {
    for (const line of table.split("\n").slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f.length < 8 || f[3] !== "01") continue;
      const [ip, p] = f[1]!.split(":");
      if (!ip || parseInt(p ?? "", 16) !== port) continue;
      const bytes = procAddress(ip, littleEndian);
      if (bytes && same(bytes, want)) {
        const uid = Number(f[7]);
        return Number.isInteger(uid) && uid >= 0 ? uid : undefined;
      }
    }
  }
  return undefined;
}

/** Linux: the kernel's own socket tables for this network namespace. */
export const procPeerUid = (read: (path: string) => Promise<string> = p => readFile(p, "utf8")): PeerUid => async (address, port) => {
  const tables = await Promise.all(["/proc/net/tcp", "/proc/net/tcp6"].map(p => read(p).catch(() => "")));
  return uidFromProcNet(tables, address, port);
};

/** The UID of the process whose socket's local end is `address:port`, from `lsof -F pun` output. */
export function uidFromLsof(output: string, address: string, port: number): number | undefined {
  const want = ipBytes(address);
  if (!want) return undefined;
  let uid: number | undefined;
  for (const line of output.split("\n")) {
    if (line.startsWith("p")) uid = undefined;
    else if (line.startsWith("u")) uid = Number(line.slice(1));
    else if (line.startsWith("n")) {
      const local = line.slice(1).split("->")[0] ?? "";
      const m = /^(.*):(\d+)$/.exec(local);
      const bytes = m ? ipBytes(m[1]!) : undefined;
      if (m && Number(m[2]) === port && bytes && same(bytes, want) && Number.isInteger(uid) && uid! >= 0) return uid;
    }
  }
  return undefined;
}

/** macOS: lsof sees other accounts' sockets only when the host runs as root; otherwise the answer is unknown. */
export const lsofPeerUid = (run: CommandRun = spawnCommand, lsof = "/usr/sbin/lsof"): PeerUid => async (address, port) => {
  const host = address.includes(":") ? `[${address}]` : address;
  const r = await run([lsof, "-nP", "-a", `-iTCP@${host}:${port}`, "-sTCP:ESTABLISHED", "-F", "pun"], 2000);
  return r.code === 0 ? uidFromLsof(r.stdout, address, port) : undefined;
};

/** This platform's answer: /proc on Linux, lsof on macOS. */
export const hostPeerUid = (platform: string): PeerUid => platform === "darwin" ? lsofPeerUid() : procPeerUid();
