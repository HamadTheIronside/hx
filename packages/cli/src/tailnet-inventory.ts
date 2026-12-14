// Inventory from the local Tailscale CLI, independent of HTTP discovery.
import { readFile } from "node:fs/promises";
import type { Deps, Peer } from "./types.ts";

export const MAC_APP_CLI = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

export class HxError extends Error {
  constructor(
    message: string,
    public code = 1,
  ) {
    super(message);
  }
}

export interface TailscaleState {
  backendState: string;
  loginUser?: string;
  tailnet?: string;
  peers: Peer[];
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;

function toPeer(value: unknown, self: boolean): Peer {
  const raw = record(value);
  if (!raw) throw new HxError("Invalid Tailscale peer inventory");
  const dns = (text(raw.DNSName) ?? "").replace(/\.$/, "");
  return {
    name: text(raw.HostName) || dns.split(".")[0] || "unknown",
    ...(typeof raw.ID === "string" && raw.ID ? { stableId: raw.ID } : {}),
    dns,
    ips: Array.isArray(raw.TailscaleIPs) ? raw.TailscaleIPs.filter((ip): ip is string => typeof ip === "string") : [],
    online: self || raw.Online === true,
    self,
    os: text(raw.OS),
  };
}

export function parseTailscaleStatus(json: unknown): TailscaleState {
  const status = record(json);
  const peers: Peer[] = [];
  if (status?.Self != null) peers.push(toPeer(status.Self, true));
  if (status?.Peer != null) {
    const roster = record(status.Peer);
    if (!roster) throw new HxError("Invalid Tailscale peer inventory");
    for (const peer of Object.values(roster)) peers.push(toPeer(peer, false));
  }
  const selfUserId = record(status?.Self)?.UserID;
  return {
    backendState: text(status?.BackendState) ?? "Unknown",
    loginUser: text(record(record(status?.User)?.[String(selfUserId)])?.LoginName),
    tailnet: text(record(status?.CurrentTailnet)?.Name) ?? text(status?.MagicDNSSuffix),
    peers,
  };
}

/** Inventory source: `tailscale status --json`, or the JSON file named by
 * HX_TAILSCALE_STATUS_FILE for clients whose Tailscale cannot provide the CLI
 * (same shape; the file is re-read on every call). Clear errors when missing / logged out. */

/** Validate HX_TAILNET_PROXY early so a config typo fails clearly, before any send. */
export function tailnetProxy(env: Deps["env"]): string | false {
  const proxy = env?.HX_TAILNET_PROXY;
  if (!proxy) return false;
  const url = URL.parse(proxy);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname
      || (url.pathname !== "" && url.pathname !== "/") || url.search || url.hash) {
    throw new HxError("HX_TAILNET_PROXY must be an http(s) proxy URL without a path, query or fragment");
  }
  return proxy;
}

export async function tailscaleState(deps: Deps, signal?: AbortSignal): Promise<TailscaleState> {
  tailnetProxy(deps.env);
  const statusFile = deps.env?.HX_TAILSCALE_STATUS_FILE;
  if (statusFile) {
    signal?.throwIfAborted();
    let raw: string;
    try {
      raw = await readFile(statusFile, "utf8");
    } catch {
      throw new HxError(`HX_TAILSCALE_STATUS_FILE is not readable: ${statusFile}`);
    }
    signal?.throwIfAborted();
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new HxError(`HX_TAILSCALE_STATUS_FILE is not valid JSON: ${statusFile}`);
    }
    let state: TailscaleState;
    try {
      state = parseTailscaleStatus(json);
    } catch {
      throw new HxError(`HX_TAILSCALE_STATUS_FILE has an invalid peer inventory: ${statusFile}`);
    }
    if (state.backendState !== "Running") {
      throw new HxError(`Tailscale is ${state.backendState}, not connected (HX_TAILSCALE_STATUS_FILE).`);
    }
    if (!state.peers.some((peer) => peer.self)) {
      throw new HxError(`HX_TAILSCALE_STATUS_FILE has no Self peer: ${statusFile}`);
    }
    return state;
  }
  const status = async (cli: string) => {
    signal?.throwIfAborted();
    const result = await deps.exec([cli, "status", "--json"], signal ? { signal } : undefined);
    signal?.throwIfAborted();
    return result;
  };
  let res = await status("tailscale");
  if (res.code === 127 && deps.platform === "darwin") res = await status(MAC_APP_CLI);
  if (res.code === 127) throw new HxError("Tailscale is not installed. Run `hx init`.");
  let json: unknown;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    throw new HxError(`tailscale status failed: ${res.stderr.trim() || "no output"}. Is tailscaled running? Try \`hx init\`.`);
  }
  const state = parseTailscaleStatus(json);
  if (state.backendState !== "Running") {
    throw new HxError(`Tailscale is ${state.backendState}, not connected. Run \`hx init\` to sign in.`);
  }
  if (res.code !== 0) throw new HxError(`tailscale status failed (exit ${res.code})`);
  return state;
}

/** Matches a short name for inventory membership; routing must additionally enforce uniqueness. */
export function matchesNode(peer: Peer, selector: string): boolean {
  const s = selector.toLowerCase();
  return peer.name.toLowerCase() === s || peer.dns.split(".")[0]!.toLowerCase() === s;
}

/** Resolve before filtering by reachability or available modules; neither makes a name unambiguous. */
export function selectPeer<T>(items: readonly T[], selector: string, peerOf: (item: T) => Peer): T {
  const s = selector.replace(/\.$/, "").toLowerCase();
  const exact = items.filter((item) => {
    const p = peerOf(item);
    return (p.dns.includes(".") && p.dns.toLowerCase() === s) || p.ips.some((ip) => ip.toLowerCase() === s);
  });
  const chosen = exact.length ? exact : items.filter((item) => matchesNode(peerOf(item), s));
  if (!chosen.length) throw new HxError(`unknown node @${selector}. Known: ${items.map((item) => peerOf(item).name).join(", ") || "(none)"}`, 2);
  if (chosen.length > 1) {
    const candidates = chosen.map(peerOf).map((p) => `${p.name} (${[p.dns, ...p.ips].filter(Boolean).join(", ")})`);
    throw new HxError(`ambiguous node @${selector}: ${candidates.join("; ")}. Use an exact DNS name or IP.`, 2);
  }
  return chosen[0]!;
}

/** Use the complete inventory, including peers that are offline or don't serve hx. */
export function selectOperator<T>(items: T[], name: string, peerOf: (item: T) => Peer): T | undefined {
  const matches = items.filter(item => matchesNode(peerOf(item), name));
  if (matches.length > 1) throw new HxError(`Ambiguous operator @${name}: multiple tailnet peers match the configured name`);
  const [operator] = matches;
  if (operator !== undefined && peerOf(operator).name === name) return operator;
}
