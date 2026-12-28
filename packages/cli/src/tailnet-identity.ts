// Peer continuity is the same regardless of how the caller selects a destination.
import { samePeer } from "@hx-exec/sdk";
import { peerOrigin } from "./tailnet-transport.ts";
import type { NodeInfo } from "./types.ts";

export { samePeerAtAddress } from "@hx-exec/sdk";

export type DiscoveredDestination = Pick<NodeInfo, "peer" | "baseUrl">;

export function sameDiscoveredDestination(original: DiscoveredDestination, current: DiscoveredDestination): boolean {
  const origin = peerOrigin(original.peer, original.baseUrl);
  return !!origin && origin === peerOrigin(current.peer, current.baseUrl) && samePeer(original.peer, current.peer);
}
