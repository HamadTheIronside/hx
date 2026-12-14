// Direct HTTP to an hx peer. Route eligibility and operation deadlines belong to the callers.
import type { Deps, Peer } from "./types.ts";
import { HxError, tailnetProxy } from "./tailnet-inventory.ts";

const tailnetV4 = /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/;

export function peerOrigin(peer: Peer, baseUrl: string | undefined): string | undefined {
  if (!peer.online || !baseUrl) return;
  // Accept a literal HTTP origin, optionally ending in a slash, not a URL that merely normalizes to one.
  const literal = /^http:\/\/([0-9.]+)(?::[0-9]+)?\/?$/.exec(baseUrl);
  if (!literal || literal[0] !== baseUrl) return;
  const base = URL.parse(baseUrl);
  if (base && literal[1] === base.hostname && tailnetV4.test(base.hostname) && peer.ips.includes(base.hostname)) return base.origin;
}

/** No ambient HTTP proxy and no redirects, including on discovery GETs.
 * Proxy-only clients may opt in with HX_TAILNET_PROXY (an explicit proxy URL);
 * the origin is still a validated tailnet peer address. Only use a proxy whose
 * egress node is this device, so hosts keep identifying the real caller. */
export function fetchDirect(deps: Deps, origin: string, route: string, init: RequestInit): Promise<Response> {
  if (!route.startsWith("/") || route.startsWith("//") || /[\\#\x00-\x20\x7f]/.test(route)) {
    throw new Error("Invalid hx host route");
  }
  const proxy = tailnetProxy(deps.env);
  if (proxy && !peerOrigin({ online: true, ips: [new URL(origin).hostname] } as Peer, origin)) {
    throw new HxError("HX_TAILNET_PROXY only routes validated tailnet peer origins");
  }
  const request = { ...init, signal: init.signal ?? deps.signal, proxy, redirect: "error" as const };
  request.signal.throwIfAborted();
  return deps.fetch(origin + route, request);
}

export type DirectRequest = (route: string, init: RequestInit) => Promise<Response>;
