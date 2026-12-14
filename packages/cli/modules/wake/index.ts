// Module `wake`: a Wake-on-LAN relay. A sleeping machine cannot answer hx, so an always-on host on the same LAN
// sends magic packets for it. Callers name a target the host owner configured; they never supply a MAC or address.
import { defineModule } from "@hx-exec/sdk";
import { realWakeDeps, SEND_TIMEOUT_MS } from "./io.ts";

export { SEND_TIMEOUT_MS };

export interface WakeDeps {
  /** Send one UDP broadcast datagram to address:port. Rejects when it could not be sent. */
  send: (packet: Uint8Array, address: string, port: number) => Promise<void>;
}

export interface WakeTarget {
  /** Lowercase, ':'-separated. */
  mac: string;
  broadcast: string;
  port: 7 | 9;
}

export interface WakeSettings {
  targets: Record<string, WakeTarget>;
  packets: number;
}

export const DEFAULT_BROADCAST = "255.255.255.255";
export const DEFAULT_PORT = 9;
export const DEFAULT_PACKETS = 3;

const TARGET_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MAC = /^[0-9a-f]{2}([:-])[0-9a-f]{2}(?:\1[0-9a-f]{2}){4}$/i;
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], where: string) {
  const unknown = Object.keys(value).filter(key => !allowed.includes(key));
  if (unknown.length) throw new Error(`${where}: unknown key${unknown.length > 1 ? "s" : ""} ${unknown.map(key => JSON.stringify(key)).join(", ")} (allowed: ${allowed.join(", ")})`);
}

/** "AA-BB-CC-DD-EE-FF" or "aa:bb:..." -> "aa:bb:cc:dd:ee:ff"; throws on anything else. */
export function normaliseMac(value: unknown): string {
  if (typeof value !== "string" || !MAC.test(value)) throw new Error("wake: mac must look like aa:bb:cc:dd:ee:ff (or aa-bb-cc-dd-ee-ff)");
  return value.toLowerCase().replaceAll("-", ":");
}

/** Validate host-supplied settings (the relay config). Missing settings: nothing to wake, 3 packets. */
export function wakeSettings(value: unknown): WakeSettings {
  if (value === undefined) return { targets: {}, packets: DEFAULT_PACKETS };
  if (!isObject(value)) throw new Error("wake settings must be an object");
  onlyKeys(value, ["targets", "packets"], "wake settings");
  const packets = value.packets ?? DEFAULT_PACKETS;
  if (typeof packets !== "number" || !Number.isInteger(packets) || packets < 1 || packets > 10)
    throw new Error("wake settings: packets must be an integer from 1 to 10");
  const raw = value.targets ?? {};
  if (!isObject(raw)) throw new Error("wake settings: targets must be an object of name -> { mac, broadcast?, port? }");
  const targets: Record<string, WakeTarget> = {};
  for (const [name, target] of Object.entries(raw)) {
    if (!TARGET_NAME.test(name)) throw new Error(`wake settings: target name ${JSON.stringify(name)} must match ${TARGET_NAME.source}`);
    const where = `wake target ${name}`;
    if (!isObject(target)) throw new Error(`${where} must be an object { mac, broadcast?, port? }`);
    onlyKeys(target, ["mac", "broadcast", "port"], where);
    let mac: string;
    try { mac = normaliseMac(target.mac); } catch (error) { throw new Error(`${where}: ${(error as Error).message.replace(/^wake: /, "")}`); }
    const broadcast = target.broadcast ?? DEFAULT_BROADCAST;
    if (typeof broadcast !== "string" || !IPV4.test(broadcast)) throw new Error(`${where}: broadcast must be an IPv4 address such as 192.0.2.255`);
    const port = target.port ?? DEFAULT_PORT;
    if (port !== 7 && port !== 9) throw new Error(`${where}: port must be 7 or 9`);
    targets[name] = { mac, broadcast, port };
  }
  return { targets, packets };
}

/** The Wake-on-LAN magic packet: 6 bytes of 0xff, then the MAC 16 times (102 bytes). */
export function magicPacket(mac: string): Uint8Array {
  const bytes = normaliseMac(mac).split(":").map(octet => parseInt(octet, 16));
  const packet = new Uint8Array(6 + 16 * 6).fill(0xff, 0, 6);
  for (let i = 0; i < 16; i++) packet.set(bytes, 6 + i * 6);
  return packet;
}

const text = { type: "string" } as const;
const targetSchema = {
  type: "object",
  required: ["name", "mac", "broadcast", "port"],
  properties: { name: text, mac: text, broadcast: text, port: { type: "integer", enum: [7, 9] } },
} as const;
export const wakeTargetsResponse = {
  type: "object",
  required: ["targets"],
  properties: { targets: { type: "array", items: targetSchema } },
} as const;
export const wakeSendBody = {
  type: "object",
  required: ["target"],
  additionalProperties: false,
  properties: {
    confirm: { type: "boolean", description: "Must be true (the CLI sets it after asking, or with --yes)" },
    target: { ...text, description: "A target name the host owner configured (see wake.targets)" },
  },
} as const;
export const wakeSendResponse = {
  type: "object",
  required: ["target", "mac", "packets"],
  properties: { target: text, mac: text, packets: { type: "integer", "x-hx-summary": "Magic packets sent" } },
} as const;

const fail = (status: number, error: string) => Response.json({ error }, { status });

export const wakeModule = (deps: WakeDeps, settings?: unknown) => {
  const config = wakeSettings(settings);
  return defineModule("wake", [
    {
      action: "targets",
      summary: "Machines this host can wake",
      method: "GET",
      path: "/wake",
      hx: { readOnly: true, scope: "read" },
      response: wakeTargetsResponse,
      handler: async () => ({
        targets: Object.keys(config.targets).sort().map(name => ({ name, ...config.targets[name]! })),
      }),
    },
    {
      action: "send",
      summary: "Send Wake-on-LAN magic packets to a configured target; it does not wait, so check the machine later",
      method: "POST",
      path: "/wake",
      hx: { readOnly: false, scope: "actions", confirm: true },
      body: wakeSendBody,
      response: wakeSendResponse,
      handler: async ({ request }) => {
        const body: unknown = await request.json().catch(() => undefined);
        if (!isObject(body)) return fail(400, "Expected a JSON object { confirm: true, target }");
        if (body.confirm !== true) return fail(409, "Expected confirm: true");
        if (Object.keys(body).some(key => key !== "confirm" && key !== "target")) return fail(400, "Only confirm and target are accepted");
        if (typeof body.target !== "string") return fail(400, "target must be a configured target name");
        const name = body.target;
        if (!Object.hasOwn(config.targets, name)) return fail(404, "unknown wake target");
        const { mac, broadcast, port } = config.targets[name]!;
        const packet = magicPacket(mac);
        try {
          for (let i = 0; i < config.packets; i++) await deps.send(packet, broadcast, port);
        } catch {
          return fail(502, "Could not send the wake packets; nothing is known to have reached the target");
        }
        return { target: name, mac, packets: config.packets };
      },
    },
  ]);
};

/** Loading this file by path (`{"modules": [".../wake/index.ts"]}`) serves the module with no targets: send always 404s. */
export const procedures = wakeModule(realWakeDeps());
