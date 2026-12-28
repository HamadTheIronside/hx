// Reading `tailscale status --json` and telling one node from another, as the hx client does.

/** A failure the hx client reports: its message, and the exit code of the command. */
export class HxError extends Error {
  constructor(
    message: string,
    public code = 1,
  ) {
    super(message);
  }
}

export interface Peer {
  /** Display name and `@selector` (Tailscale HostName). */
  name: string;
  /** Tailscale stable node ID, not the rotating node key. */
  stableId?: string;
  /** MagicDNS name without the trailing dot ("" when unknown). */
  dns: string;
  ips: string[];
  online: boolean;
  self: boolean;
  os?: string;
  /** Tailscale ACL tags (`tag:server`); absent on user-owned devices. */
  tags?: string[];
  /** true: the node serves Tailscale SSH (advertises host keys). false: its status says it does not (the macOS app cannot),
   * so `hx run` goes through its hx host. Absent: the status source does not say (no host keys reported for any node). */
  tailscaleSsh?: boolean;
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

/** Tailscale SSH evidence for one node. Real tailscaled omits an empty `sshHostKeys`, so its absence means "no Tailscale
 * SSH" only when the status source reports host keys at all (some node has them). A source that never reports them (a
 * shim built from `tailscale status` text) leaves every node unknown. */
function sshEvidence(raw: Record<string, unknown>, sourceReportsKeys: boolean): boolean | undefined {
  const keys = raw.sshHostKeys;
  if (Array.isArray(keys)) return keys.length > 0;
  return sourceReportsKeys ? false : undefined;
}

function toPeer(value: unknown, self: boolean, sourceReportsKeys: boolean): Peer {
  const raw = record(value);
  if (!raw) throw new HxError("Invalid Tailscale peer inventory");
  const dns = (text(raw.DNSName) ?? "").replace(/\.$/, "");
  const ssh = sshEvidence(raw, sourceReportsKeys);
  return {
    name: text(raw.HostName) || dns.split(".")[0] || "unknown",
    ...(typeof raw.ID === "string" && raw.ID ? { stableId: raw.ID } : {}),
    dns,
    ips: Array.isArray(raw.TailscaleIPs) ? raw.TailscaleIPs.filter((ip): ip is string => typeof ip === "string") : [],
    online: self || raw.Online === true,
    self,
    os: text(raw.OS),
    ...(Array.isArray(raw.Tags) && raw.Tags.length ? { tags: raw.Tags.filter((tag): tag is string => typeof tag === "string").map((tag) => tag.toLowerCase()) } : {}),
    // A node advertises SSH host keys only while it serves Tailscale SSH (RunSSH); the macOS app never does.
    ...(ssh === undefined ? {} : { tailscaleSsh: ssh }),
  };
}

export function parseTailscaleStatus(json: unknown): TailscaleState {
  const status = record(json);
  const peers: Peer[] = [];
  const roster = status?.Peer == null ? {} : record(status.Peer);
  if (!roster) throw new HxError("Invalid Tailscale peer inventory");
  const sourceReportsKeys = [status?.Self, ...Object.values(roster)].some((raw) => Array.isArray(record(raw)?.sshHostKeys));
  if (status?.Self != null) peers.push(toPeer(status.Self, true, sourceReportsKeys));
  for (const peer of Object.values(roster)) peers.push(toPeer(peer, false, sourceReportsKeys));
  const selfUserId = record(status?.Self)?.UserID;
  return {
    backendState: text(status?.BackendState) ?? "Unknown",
    loginUser: text(record(record(status?.User)?.[String(selfUserId)])?.LoginName),
    tailnet: text(record(status?.CurrentTailnet)?.Name) ?? text(status?.MagicDNSSuffix),
    peers,
  };
}

/** Matches a short name for inventory membership; routing must additionally enforce uniqueness. */
export function matchesNode(peer: Peer, selector: string): boolean {
  const s = selector.toLowerCase();
  return peer.name.toLowerCase() === s || peer.dns.split(".")[0]!.toLowerCase() === s;
}

/** Resolve before filtering by reachability or available plugins; neither makes a name unambiguous. */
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

/** The same node, as `original` and `current` saw it: names and stable ID agree (node keys may rotate). */
export function samePeer(original: Peer, current: Peer): boolean {
  // Once a stable ID was observed, a missing ID is not a DNS fallback. Node keys may rotate.
  return original.name === current.name && original.self === current.self &&
    (original.stableId ? current.stableId === original.stableId : original.dns === current.dns);
}

/** Whether `current` (one of `peers`) is still the node `original` was, online and alone at `address`. */
export function samePeerAtAddress(original: Peer, current: Peer, address: string, peers: readonly Peer[]): boolean {
  if (!current.online || !samePeer(original, current)) return false;
  if (original.ips.includes(address)) {
    return current.ips.includes(address) && !peers.some(other => other !== current && other.ips.includes(address));
  }
  // Native SSH may use the original DNS fallback when the inventory provides no address.
  if ((original.dns || original.name) !== address || (current.dns || current.name) !== address) return false;
  try { return selectPeer(peers, address, peer => peer) === current; }
  catch { return false; }
}
