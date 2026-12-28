// The host's only authentication: tailscaled says who owns the TCP peer (LocalAPI whois). Nothing the client
// sends can claim an identity. By default only this node's owner (the login the node is signed in as) gets in;
// a host config may allow more logins and tagged nodes (`allowedLogins`), each with a ceiling: `read` reaches
// read-only procedures only, `write` reaches everything. The owner is always `write`. A tagged host has no
// owner, so only `allowedLogins` gets in. Everyone else is 403; an unreachable or logged-out tailscaled is 503.
// An entry may name plugins (`{ceiling, plugins}`): its caller reaches only their procedures (core.ts enforces the
// grant the gate hands on). A caller that also matches a whole-host entry gets that entry alone.
// Which paths need the site owner is the build's choice (`ownerOnly`).
// A call from this node's own address passes whois as the node itself, whichever OS account made it. Such a call
// keeps its ceiling only when the connecting socket belongs to the host's own account, its operator account or root
// (`peerUid`); any other account, or one that cannot be told, gets `read` at most and no fresh or owner-only route.
import type { Client } from "@hx-exec/sdk";
import { callerIdentity, selfIdentity, type LocalApi, type Whois } from "./localapi.ts";
import { ipBytes, type PeerUid } from "./peer-uid.ts";

/** The most a caller may do: `read` reaches read-only procedures only. */
export type Ceiling = "read" | "write";

/** An entry limited to the named plugins' procedures, at most `ceiling` there. */
export interface PluginLimit { ceiling: Ceiling; plugins: readonly string[] }

/** Login (case-insensitive) or `tag:<name>` -> ceiling for the whole host, or a plugin limit. */
export type AllowedLogins = Readonly<Record<string, Ceiling | PluginLimit>>;

/** What a plugin-limited caller may reach: plugin name -> ceiling. */
export type Grant = ReadonlyMap<string, Ceiling>;

export interface GateOptions {
  localapi: LocalApi;
  /** The app behind the gate; `ceiling` is the most this caller may do. `login` is the node owner's login, set
   * only when this call was checked with a fresh whois (secret-access routes). */
  handle: (request: Request, peer: string, ceiling: Ceiling, login?: string, client?: Client,
    /** Set only for a plugin-limited caller: the app must refuse everything outside it. */
    grant?: Grant) => Response | Promise<Response>;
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
  /** Which local UID owns the client end of a connection from this machine itself; without it such calls are untrusted. */
  peerUid?: PeerUid;
  /** The host's own UID; calls from this machine are trusted from it and from root. */
  hostUid?: number;
  /** The config's operator account, whose power operator procedures already carry; trusted like the host's own UID. */
  operatorUid?: number;
}

/** Who the connection belongs to: the machine name without the tailnet suffix, and the login unless it is tagged. */
const clientOf = (who: Whois, login: string | undefined): Client =>
  ({ node: who.Node?.Name?.split(".")[0] ?? "", ...(login ? { login } : {}) });

type Verdict = { ok: true; ceiling: Ceiling; login?: string; client?: Client; grant?: Grant } | { ok: false; status: 403 | 503; error: string };

/** Whether `ip` is one of this node's own Tailscale addresses (whois then names this node itself). */
function fromSelf(ip: string, own: readonly string[] | undefined): boolean {
  const peer = ipBytes(ip);
  return Boolean(peer && own?.some(address => ipBytes(address)?.every((x, i) => x === peer[i])));
}

const refuse = (status: 403 | 503, error: string): Verdict => ({ ok: false, status, error });
const higher = (a: Ceiling | undefined, b: Ceiling | undefined): Ceiling | undefined => a === "write" || b === "write" ? "write" : a ?? b;

/** Every entry a caller matches: a whole-host one wins alone; limited ones add up, plugin by plugin. */
function admit(entries: readonly (Ceiling | PluginLimit | undefined)[]): { ceiling: Ceiling; grant?: Grant } | undefined {
  let whole: Ceiling | undefined;
  let limited: Ceiling | undefined;
  const grant = new Map<string, Ceiling>();
  for (const entry of entries) {
    if (typeof entry === "string") whole = higher(whole, entry);
    else if (entry) {
      limited = higher(limited, entry.ceiling);
      for (const plugin of entry.plugins) grant.set(plugin, higher(grant.get(plugin), entry.ceiling)!);
    }
  }
  if (whole) return { ceiling: whole };
  return limited ? { ceiling: limited, grant } : undefined;
}

export function createGate(options: GateOptions) {
  const { localapi, handle, now } = options;
  const cacheMs = options.cacheMs ?? 10_000;
  const accepted = new Map<string, { until: number; ceiling: Ceiling; client: Client; grant?: Grant }>();
  const logins = new Map<string, Ceiling | PluginLimit>();
  const tags = new Map<string, Ceiling | PluginLimit>();
  for (const [name, entry] of Object.entries(options.allowedLogins ?? {})) {
    const key = name.trim().toLowerCase();
    (key.startsWith("tag:") ? tags : logins).set(key, entry);
  }

  /** Undefined when the account is trusted; else why a call from this machine itself is not. */
  async function localAccountDoubt(port: number, ip: string): Promise<string | undefined> {
    const uid = await options.peerUid?.(ip, port).catch(() => undefined);
    if (uid !== undefined && (uid === 0 || uid === options.hostUid || uid === options.operatorUid)) return undefined;
    return uid === undefined ? "a call from this machine whose local account could not be determined"
      : `a call from local account ${uid} on this machine; only the host's own account, its operator account or root has the owner's access`;
  }

  async function decide(ip: string, port: number, secret: boolean, fresh: boolean): Promise<Verdict> {
    const cached = accepted.get(ip);
    if (!secret && !fresh && cached && cached.until > now()) return { ok: true, ceiling: cached.ceiling, client: cached.client, ...(cached.grant ? { grant: cached.grant } : {}) };
    const status = await localapi.status();
    const { running, owner } = selfIdentity(status);
    if (!running) return refuse(503, "tailscale unavailable");
    // From this machine: null when its account is trusted, else why not. Never cached: each connection may belong
    // to another account.
    const doubt = fromSelf(ip, status?.Self?.TailscaleIPs) ? await localAccountDoubt(port, ip) ?? null : undefined;
    if (!owner && (secret || fresh || (!logins.size && !tags.size))) return refuse(403, "this node has no owner login; allow callers with allowedLogins in the host config");
    const who = await localapi.whois(ip.includes(":") ? `[${ip}]:${port}` : `${ip}:${port}`);
    if (who.status === 0 || who.status >= 500) return refuse(503, "tailscale unavailable");
    if (who.status !== 200 || !who.body) return refuse(403, "not a tailnet peer");
    const { login, tags: peerTags } = callerIdentity(who.body);
    if (doubt && (secret || fresh)) return refuse(403, `forbidden: ${doubt}`);
    let admitted: ReturnType<typeof admit>;
    if (peerTags.length) {
      // A tagged node has no user: only its tags can admit it, never the login its profile shows.
      if (secret || fresh) return refuse(403, "tagged nodes are not allowed");
      admitted = admit(peerTags.map(tag => tags.get(tag)));
      if (!admitted) return refuse(403, "tagged nodes are not allowed");
    } else {
      if (!login) return refuse(403, "forbidden");
      if (secret) {
        if (login !== owner || login !== options.operatorLogin?.toLowerCase()) return refuse(403, "forbidden");
        return { ok: true, ceiling: "write", client: clientOf(who.body, login) };
      }
      // Secret-access routes: the node owner only, whatever allowedLogins admits elsewhere.
      if (fresh) return login === owner ? { ok: true, ceiling: "write", login, client: clientOf(who.body, login) } : refuse(403, "forbidden");
      admitted = admit([login === owner ? "write" : logins.get(login)]);
      if (!admitted) return refuse(403, "forbidden");
    }
    const client = clientOf(who.body, peerTags.length ? undefined : login);
    if (doubt) return { ok: true, ...admitted, ceiling: "read", client };
    if (doubt === undefined) accepted.set(ip, { until: now() + cacheMs, ...admitted, client });
    return { ok: true, ...admitted, client };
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
    return handle(request, peer.address, verdict.ceiling, verdict.login, verdict.client, verdict.grant);
  };
}
