// Selected-peer requests bind the caller's selector to the originally discovered HTTP destination.
import { samePeerAtAddress } from "./tailnet-identity.ts";
import { HxError, selectPeer, tailscaleState, type TailscaleState } from "./tailnet-inventory.ts";
import { fetchDirect, peerOrigin } from "./tailnet-transport.ts";
import type { Deps, NodeInfo, Peer } from "./types.ts";

interface PeerSelection {
  peer: Peer;
  selector: string;
  address: string;
}

/** Check the original selector and address without choosing a new destination. */
export async function verifySelectedPeers(deps: Deps, signal: AbortSignal, selections: readonly PeerSelection[], invocationInventory?: TailscaleState): Promise<void> {
  if (!selections.length) return;
  signal.throwIfAborted();
  let peers: Peer[];
  try { ({ peers } = invocationInventory ?? await tailscaleState(deps, signal)); }
  catch { throw new HxError("Could not verify the selected peer's tailnet inventory"); }
  for (const { peer, selector, address } of selections) {
    // Resolve against all peers, not just reachable hx hosts.
    const current = selectPeer(peers, selector, peer => peer);
    if (!samePeerAtAddress(peer, current, address, peers)) {
      throw new HxError("The selected peer's identity or tailnet address changed");
    }
  }
  signal.throwIfAborted();
}

// Delay creating the upload stream until inventory authorization succeeds.
type SelectedRequest = (route: string, init: RequestInit, body?: () => NonNullable<RequestInit["body"]>) => Promise<Response>;

export function selectedPeerRequest(node: NodeInfo, deps: Deps, selector = node.peer.name, invocationInventory?: TailscaleState): SelectedRequest | undefined {
  const origin = peerOrigin(node.peer, node.baseUrl);
  if (!origin || node.status !== "ok" || node.host?.node !== node.peer.name) return;
  const selection = { peer: node.peer, selector, address: new URL(origin).hostname };
  return async (route, init, body) => {
    const signal = init.signal ?? deps.signal;
    // A GET with no body may use its own complete discovery snapshot, never a shared tool listing.
    const inventory = init.method === "GET" && init.body == null && !body ? invocationInventory : undefined;
    await verifySelectedPeers(deps, signal, [selection], inventory);
    signal.throwIfAborted();
    return fetchDirect(deps, origin, route, body ? { ...init, body: body() } : init);
  };
}
