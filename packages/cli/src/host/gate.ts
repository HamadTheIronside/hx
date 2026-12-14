// The host's only authentication: tailscaled says who owns the TCP peer (LocalAPI whois) and the answer
// must be this node's owner (the login the node is signed in as). Nothing the client sends can claim an
// identity. Tagged nodes, other users and addresses that are not tailnet peers are 403; an unreachable or
// logged-out tailscaled is 503. Which paths need the site owner is the build's choice (`ownerOnly`).
import { ownerLogin, type LocalApi } from "./localapi.ts";

export interface GateOptions {
  localapi: LocalApi;
  /** The app behind the gate. */
  handle: (request: Request, peer: string) => Response | Promise<Response>;
  now: () => number;
  /** How long an accepted peer IP is reused. */
  cacheMs?: number;
  /** Owner-only routes (operatorPaths, ownerOnly) require this login, with fresh whois each call; without it they are 404. */
  operatorLogin?: string;
  operatorPaths?: ReadonlySet<string>;
  /** Further routes that need the site owner (the fleet's secret and live infrastructure prefixes). */
  ownerOnly?: (url: URL) => boolean;
}

type Verdict = { ok: true } | { ok: false; status: 403 | 503; error: string };

const refuse = (status: 403 | 503, error: string): Verdict => ({ ok: false, status, error });

export function createGate(options: GateOptions) {
  const { localapi, handle, now } = options;
  const cacheMs = options.cacheMs ?? 10_000;
  const accepted = new Map<string, number>();

  async function decide(ip: string, port: number, secret: boolean): Promise<Verdict> {
    if (!secret && (accepted.get(ip) ?? 0) > now()) return { ok: true };
    const status = await localapi.status();
    if (!status || status.BackendState !== "Running") return refuse(503, "tailscale unavailable");
    const owner = ownerLogin(status);
    if (!owner) return refuse(403, "this node has no owner login");
    const who = await localapi.whois(ip.includes(":") ? `[${ip}]:${port}` : `${ip}:${port}`);
    if (who.status === 0 || who.status >= 500) return refuse(503, "tailscale unavailable");
    if (who.status !== 200 || !who.body) return refuse(403, "not a tailnet peer");
    if ((who.body.Node?.Tags?.length ?? 0) > 0) return refuse(403, "tagged nodes are not allowed");
    const login = who.body.UserProfile?.LoginName?.trim() ?? "";
    if (!login || login.toLowerCase() !== owner.toLowerCase() || (secret && login.toLowerCase() !== options.operatorLogin?.toLowerCase())) return refuse(403, "forbidden");
    if (!secret) accepted.set(ip, now() + cacheMs);
    return { ok: true };
  }

  return async (request: Request, server: { requestIP: (r: Request) => { address: string; port: number } | null }): Promise<Response> => {
    const url = new URL(request.url);
    const secret = Boolean(options.operatorPaths?.has(url.pathname) || options.ownerOnly?.(url));
    if (secret && !options.operatorLogin) return Response.json({ error: "Not Found" }, { status: 404 });
    const peer = server.requestIP(request);
    if (!peer) return Response.json({ error: "unknown peer" }, { status: 403 });
    const verdict = await decide(peer.address, peer.port, secret);
    if (!verdict.ok) return Response.json({ error: verdict.error }, { status: verdict.status });
    return handle(request, peer.address);
  };
}
