// Peer continuity is the same regardless of how the caller selects a destination.
import { selectPeer } from "./tailnet-inventory.ts";
import { peerOrigin } from "./tailnet-transport.ts";
import type { NodeInfo, Peer } from "./types.ts";

function sameIdentity(original: Peer, current: Peer): boolean {
  // Once a stable ID was observed, a missing ID is not a DNS fallback. Node keys may rotate.
  return original.name === current.name && original.self === current.self &&
    (original.stableId ? current.stableId === original.stableId : original.dns === current.dns);
}

export function samePeerAtAddress(original: Peer, current: Peer, address: string, peers: readonly Peer[]): boolean {
  if (!current.online || !sameIdentity(original, current)) return false;
  if (original.ips.includes(address)) {
    return current.ips.includes(address) && !peers.some(other => other !== current && other.ips.includes(address));
  }
  // Native SSH may use the original DNS fallback when the inventory provides no address.
  if ((original.dns || original.name) !== address || (current.dns || current.name) !== address) return false;
  try { return selectPeer(peers, address, peer => peer) === current; }
  catch { return false; }
}

export type DiscoveredDestination = Pick<NodeInfo, "peer" | "baseUrl">;

export function sameDiscoveredDestination(original: DiscoveredDestination, current: DiscoveredDestination): boolean {
  const origin = peerOrigin(original.peer, original.baseUrl);
  return !!origin && origin === peerOrigin(current.peer, current.baseUrl) && sameIdentity(original.peer, current.peer);
}
