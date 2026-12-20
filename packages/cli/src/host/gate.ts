// The host's only authentication: tailscaled says who owns the TCP peer (LocalAPI whois). Nothing the client
// sends can claim an identity. By default only this node's owner (the login the node is signed in as) gets in;
// a host config may allow more logins and tagged nodes (`allowedLogins`), each with a ceiling: `read` reaches
// read-only procedures only, `write` reaches everything. The owner is always `write`. A tagged host has no
// owner, so only `allowedLogins` gets in. Everyone else is 403; an unreachable or logged-out tailscaled is 503.
// Which paths need the site owner is the build's choice (`ownerOnly`).
import type { Client } from "@hx-exec/sdk";
import { callerIdentity, selfIdentity, type LocalApi, type Whois } from "./localapi.ts";

/** The most a caller may do: `read` reaches read-only procedures only. */
export type Ceiling = "read" | "write";

/** Login (case-insensitive) or `tag:<name>` -> ceiling. */
export type AllowedLogins = Readonly<Record<string, Ceiling>>;

export interface GateOptions {
  localapi: LocalApi;
  /** The app behind the gate; `ceiling` is the most this caller may do. `login` is the node owner's login, set
   * only when this call was checked with a fresh whois (secret-access routes). */
  handle: (request: Request, peer: string, ceiling: Ceiling, login?: string, client?: Client) => Response | Promise<Response>;
  now: () => number;
  /** How long an accepted peer IP is reused. */
  cacheMs?: number;
  /** Logins and tags admitted besides the owner (public host config `allowedLogins`). */
  allowedLogins?: AllowedLogins;
  /** Owner-only routes (operatorPaths, ownerOnly) require this login, with fresh whois each call; without it they are 404. */
  operatorLogin?: string;
  operatorPaths?: ReadonlySet<string>;
  /** Further routes that need the site owner (the fleet's secret and live infrastructure prefixes). */
  ownerOnly?: (url: URL) => boolean;
  /** Routes that need the node owner with a fresh whois on every call (no cache), without an operator login: secret-access procedures. */
  fresh?: (url: URL) => boolean;
  /** Sees every refusal on a fresh or owner-only route (audit); never the request body. */
  onRefused?: (url: URL, peer: string, status: number, error: string) => void | Promise<void>;
}

/** Who the connection belongs to: the machine name without the tailnet suffix, and the login unless it is tagged. */
const clientOf = (who: Whois, login: string | undefined): Client =>
  ({ node: who.Node?.Name?.split(".")[0] ?? "", ...(login ? { login } : {}) });

type Verdict = { ok: true; ceiling: Ceiling; login?: string; client?: Client } | { ok: false; status: 403 | 503; error: string };

const refuse = (status: 403 | 503, error: string): Verdict => ({ ok: false, status, error });
const higher = (a: Ceiling | undefined, b: Ceiling | undefined): Ceiling | undefined => a === "write" || b === "write" ? "write" : a ?? b;

export function createGate(options: GateOptions) {
  const { localapi, handle, now } = options;
  const cacheMs = options.cacheMs ?? 10_000;
  const accepted = new Map<string, { until: number; ceiling: Ceiling; client: Client }>();
  const logins = new Map<string, Ceiling>();
  const tags = new Map<string, Ceiling>();
  for (const [name, ceiling] of Object.entries(options.allowedLogins ?? {})) {
    const key = name.trim().toLowerCase();
    (key.startsWith("tag:") ? tags : logins).set(key, ceiling);
  }

  async function decide(ip: string, port: number, secret: boolean, fresh: boolean): Promise<Verdict> {
    const cached = accepted.get(ip);
    if (!secret && !fresh && cached && cached.until > now()) return { ok: true, ceiling: cached.ceiling, client: cached.client };
    const { running, owner } = selfIdentity(await localapi.status());
    if (!running) return refuse(503, "tailscale unavailable");
    if (!owner && (secret || fresh || (!logins.size && !tags.size))) return refuse(403, "this node has no owner login; allow callers with allowedLogins in the host config");
    const who = await localapi.whois(ip.includes(":") ? `[${ip}]:${port}` : `${ip}:${port}`);
    if (who.status === 0 || who.status >= 500) return refuse(503, "tailscale unavailable");
    if (who.status !== 200 || !who.body) return refuse(403, "not a tailnet peer");
    const { login, tags: peerTags } = callerIdentity(who.body);
    let ceiling: Ceiling | undefined;
    if (peerTags.length) {
      // A tagged node has no user: only its tags can admit it, never the login its profile shows.
      if (secret || fresh) return refuse(403, "tagged nodes are not allowed");
      for (const tag of peerTags) ceiling = higher(ceiling, tags.get(tag));
      if (!ceiling) return refuse(403, "tagged nodes are not allowed");
    } else {
      if (!login) return refuse(403, "forbidden");
      if (secret) {
        if (login !== owner || login !== options.operatorLogin?.toLowerCase()) return refuse(403, "forbidden");
        return { ok: true, ceiling: "write", client: clientOf(who.body, login) };
      }
      // Secret-access routes: the node owner only, whatever allowedLogins admits elsewhere.
      if (fresh) return login === owner ? { ok: true, ceiling: "write", login, client: clientOf(who.body, login) } : refuse(403, "forbidden");
      ceiling = login === owner ? "write" : logins.get(login);
      if (!ceiling) return refuse(403, "forbidden");
    }
    const client = clientOf(who.body, peerTags.length ? undefined : login);
    accepted.set(ip, { until: now() + cacheMs, ceiling, client });
    return { ok: true, ceiling, client };
  }

  return async (request: Request, server: { requestIP: (r: Request) => { address: string; port: number } | null }): Promise<Response> => {
    const url = new URL(request.url);
    const secret = Boolean(options.operatorPaths?.has(url.pathname) || options.ownerOnly?.(url));
    const fresh = !secret && Boolean(options.fresh?.(url));
    if (secret && !options.operatorLogin) return Response.json({ error: "Not Found" }, { status: 404 });
    const peer = server.requestIP(request);
    const refused = async (status: 403 | 503, error: string) => {
      if (secret || fresh) await options.onRefused?.(url, peer?.address ?? "", status, error);
      return Response.json({ error }, { status });
    };
    if (!peer) return refused(403, "unknown peer");
    const verdict = await decide(peer.address, peer.port, secret, fresh);
    if (!verdict.ok) return refused(verdict.status, verdict.error);
    return handle(request, peer.address, verdict.ceiling, verdict.login, verdict.client);
  };
}
