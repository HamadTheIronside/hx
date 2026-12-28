// The generic light host, shared by the fleet and public builds: the well-known documents, procedure
// dispatch, and a listener that follows this node's Tailscale IPv4 address (never 0.0.0.0, so nothing on the
// LAN or any other interface can reach it; only the public host's `listen` setting binds another address). Fleet-only routes live in serve.ts; nothing here knows the site.
import { abortableSleep, checkRequest, errorResponse, MAX_BODY_BYTES, type Client, type Procedure, type Route } from "@hx-exec/sdk";
import { HX_CONTRACT_GENERATION } from "../../../contract/src/generation.ts";
import { contractHash, pluginHash, openApiDocument, WELL_KNOWN } from "./define.ts";
import type { Ceiling, Grant } from "./gate.ts";
import { tailscaleIPv4, type LocalApi } from "./localapi.ts";
import type { PeerUid } from "./peer-uid.ts";

export { abortableSleep, MAX_BODY_BYTES };

export const HOST_PORT = 7710;
export const FIRST_RETRY_MS = 1000;
export const MAX_RETRY_MS = 30_000;
export const WATCH_MS = 15_000;

export type RequestIP = { requestIP: (r: Request) => { address: string; port: number } | null };
export type HostFetch = (request: Request, server: RequestIP) => Response | Promise<Response>;

export interface HostIO {
  clientTransportConfigured?: boolean;
  localapi: LocalApi;
  /** Which local UID owns a connection from this machine itself, and the host's own UID (see the gate). */
  peerUid?: PeerUid;
  hostUid?: number;
  serve: (opts: { hostname: string; port: number; maxComputeBody?: number; operatorPaths?: ReadonlySet<string>;
    /** Public host: the largest request body any route accepts, and the idle timeout a request's route asks for. */
    maxBody?: number; timeoutFor?: (method: string, path: string) => number | undefined; fetch: HostFetch }) => { port: number; stop: () => void };
  /** Resolves after `ms`, or as soon as `signal` aborts. */
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  now: () => number;
  log: (line: string) => void;
}

/** Where a plugin comes from: compiled into this build, an official plugin enabled by name, or a local file. */
export type PluginOrigin = "builtin" | "plugin" | "module";
export interface PluginEntry { name: string; origin: PluginOrigin; hash: string }

export const json = (status: number, body: unknown) => Response.json(body, { status });

/** The light host's own idle limit, unless a procedure or route sets its own (the body limit is `MAX_BODY_BYTES`). */
export const IDLE_TIMEOUT_SECONDS = 45;
/** A file transfer's idle seconds unless it sets its own: the longest Bun allows. The client gives up on no progress. */
export const TRANSFER_IDLE_TIMEOUT_SECONDS = 255;

/** A declared limit in bytes; `"none"` is as much as the listener can be told to accept. */
const byteLimit = (declared: number | "none" | undefined, fallback = MAX_BODY_BYTES) => declared === "none" ? Number.MAX_SAFE_INTEGER : declared ?? fallback;

/** The request with its body passed through as it arrives, failing once it exceeds `max` bytes. */
function cappedBody(request: Request, max: number): { request: Request; exceeded: () => boolean } | undefined {
  if (Number(request.headers.get("content-length")) > max) return undefined;
  let size = 0;
  let over = false;
  const body = request.body!.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, controller) {
    size += chunk.byteLength;
    if (size > max) { over = true; controller.error(new Error("Request body too large")); }
    else controller.enqueue(chunk);
  } }));
  return { request: new Request(request, { body }), exceeded: () => over };
}

/** The request with its body read in full, or undefined when the body is larger than `max` bytes. */
export async function boundedBody(request: Request, max: number): Promise<Request | undefined> {
  if (!request.body) return request;
  if (Number(request.headers.get("content-length")) > max) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > max) return undefined;
    chunks.push(chunk);
  }
  return new Request(request, { body: Buffer.concat(chunks) });
}

/** Where the host listens: the Tailscale address, the node name and (when tailscaled reports one) the MagicDNS name. */
export interface Listening { ip: string; node: string; dns?: string }

const where = (ip: string, st: Awaited<ReturnType<LocalApi["status"]>>): Listening => {
  const dns = st?.Self?.DNSName?.replace(/\.$/, "");
  return { ip, node: st?.Self?.HostName || ip, ...(dns ? { dns } : {}) };
};

/**
 * Before the identity gate: whois proves which device opened the connection, not which program on it. A web page
 * in the owner's browser reaches the same address, so refuse what only a browser sends. The Host must name this
 * host (blocks DNS rebinding); any Origin, and any Sec-Fetch-Site other than a typed URL ("none"), is a
 * cross-origin browser request. hx clients send neither.
 */
export function guardBrowser(at: Listening, port: () => number, next: HostFetch): HostFetch {
  return (request, server) => {
    const host = request.headers.get("host")?.toLowerCase().replace(/\.(?=:\d+$|$)/, "");
    const p = port();
    const names = [at.ip, at.node, at.dns].filter((name): name is string => Boolean(name)).map(name => name.toLowerCase());
    if (!host || !names.some(name => host === `${name}:${p}` || (p === 80 && host === name))) {
      return json(421, { error: "Misdirected request: the Host header does not name this hx host" });
    }
    const site = request.headers.get("sec-fetch-site");
    if (request.headers.has("origin") || (site !== null && site !== "none")) {
      return json(403, { error: "Browser cross-origin requests are not accepted" });
    }
    return next(request, server);
  };
}

/** Wait for tailscaled to be running with an IPv4 address (boot order, sign-in): 1 s, doubling, at most 30 s apart. */
export async function waitForAddress(io: HostIO, signal: AbortSignal): Promise<Listening | undefined> {
  let delay = FIRST_RETRY_MS;
  let waiting = false;
  while (!signal.aborted) {
    const st = await io.localapi.status();
    const ip = tailscaleIPv4(st);
    if (ip) return where(ip, st);
    if (!waiting && !st && io.clientTransportConfigured) {
      io.log("HX_TAILSCALE_STATUS_FILE and HX_TAILNET_PROXY are client-only. hx host needs a local tailnet address and trusted peer whois. No listener started.");
    }
    if (!waiting) io.log(`waiting for tailscale (${st ? st.BackendState ?? "no address yet" : "tailscaled not reachable"})`);
    waiting = true;
    await io.sleep(delay, signal);
    delay = Math.min(delay * 2, MAX_RETRY_MS);
  }
  return undefined;
}

export interface CoreOptions {
  node: string;
  version: string;
  procedures: Procedure[];
  /** Plugin name -> origin; unlisted plugins are builtin. */
  origins?: ReadonlyMap<string, PluginOrigin>;
  /** The official plugins compiled into this build, with versions and whether they are enabled. */
  plugins?: readonly { name: string; version: string; access: string; enabled: boolean }[];
  /** `METHOD /path` of a route that exists but is switched off -> what to tell the caller. */
  disabled?: ReadonlyMap<string, string>;
  /** Raw routes: tried after the documents and procedures, longest prefix first. */
  routes?: readonly Route[];
  /** The durable audit sink handed to procedures as `ctx.audit`; unset, procedures see none. */
  audit?: (row: Readonly<Record<string, string | number | boolean | null>>) => Promise<void>;
  /** The HTTP status a handler error stands for; a ProcedureError carries its own; anything else is a 500. */
  errorStatus?: (e: unknown) => number | undefined;
  onError: (e: unknown) => void;
}

/** The well-known documents and procedure dispatch, with a count of in-flight writes. */
export function hostCore(opts: CoreOptions) {
  /** The two documents' contents for the given procedures and catalog entries. */
  const describe = (procedures: readonly Procedure[], plugins: CoreOptions["plugins"]) => {
    const doc = openApiDocument([...procedures], opts.node);
    const names = [...new Set(procedures.filter(p => !(p as { transportOnly?: boolean }).transportOnly).map(p => p.module))];
    const modules: PluginEntry[] = names.map(name => ({ name, origin: opts.origins?.get(name) ?? "builtin", hash: pluginHash(doc, name) }));
    const wellKnown = { node: opts.node, version: opts.version, contractGeneration: HX_CONTRACT_GENERATION, contractHash: contractHash(doc),
      openapi: `${WELL_KNOWN}/openapi.json`, modules, ...(plugins ? { plugins } : {}) };
    return { doc, wellKnown };
  };
  const { doc, wellKnown } = describe(opts.procedures, opts.plugins);
  const routes = new Map(opts.procedures.map((p) => [`${p.method} ${p.path}`, p]));
  const raw = [...opts.routes ?? []].sort((a, b) => b.prefix.length - a.prefix.length);
  const rawRoute = (path: string) => raw.find(r => path === r.prefix || path.startsWith(`${r.prefix}/`));
  let activeWrites = 0;

  /** Whether a plugin-limited caller may call this procedure. Secret-access and operator-only ones never. */
  const granted = (p: Procedure, grant: Grant, ceiling: Ceiling) => grant.has(p.module) && p.hx.access !== "secret" && !p.operatorOnly &&
    (p.hx.readOnly || (ceiling === "write" && grant.get(p.module) === "write"));

  async function tracked<T>(write: boolean, run: () => Promise<T>): Promise<T> {
    const n = write ? 1 : 0;
    activeWrites += n;
    try { return await run(); } finally { activeWrites -= n; }
  }

  return {
    doc,
    wellKnown,
    tracked,
    /** The two well-known documents, or undefined for any other request. A plugin-limited caller's list only what it can reach. */
    documents(request: Request, url: URL, grant?: Grant, ceiling: Ceiling = "write"): Response | undefined {
      if (request.method !== "GET" || (url.pathname !== WELL_KNOWN && url.pathname !== wellKnown.openapi)) return undefined;
      const view = grant ? describe(opts.procedures.filter(p => granted(p, grant, ceiling)), opts.plugins?.filter(p => grant.has(p.name))) : { doc, wellKnown };
      return json(200, url.pathname === WELL_KNOWN ? view.wellKnown : view.doc);
    },
    /**
     * For a plugin-limited caller: the ceiling on the procedure it asks for, or the 403 for anything else (other
     * plugins, raw routes, paths that do not exist).
     */
    limit(method: string, path: string, grant: Grant, ceiling: Ceiling): Ceiling | Response {
      const procedure = routes.get(`${method} ${path}`);
      if (!procedure || !grant.has(procedure.module) || procedure.hx.access === "secret" || procedure.operatorOnly) {
        return json(403, { error: `Your access to this host is limited to these plugins: ${[...grant.keys()].join(", ")}` });
      }
      if (!granted(procedure, grant, ceiling)) {
        return json(403, { error: `${procedure.module}.${procedure.action} changes this machine; your access to this plugin is read-only` });
      }
      return grant.get(procedure.module) === "write" ? ceiling : "read";
    },
    /** Paths of secret-access and operator-only procedures: the gate checks these with a fresh whois on every call. */
    freshPaths: new Set(opts.procedures.filter(p => p.hx.access === "secret" || p.operatorOnly).map(p => p.path)) as ReadonlySet<string>,
    /** The procedure for this request, else the raw route that answers its path. */
    target(method: string, path: string): Procedure | Route | undefined {
      return routes.get(`${method} ${path}`) ?? rawRoute(path);
    },
    /** The largest body any procedure or route accepts, at least the host's own limit. */
    maxBody: Math.max(MAX_BODY_BYTES, ...opts.procedures.map(p => byteLimit(p.maxBodyBytes, 0)), ...raw.map(r => byteLimit(r.maxBodyBytes, 0))),
    /** Answer a raw route: it needs the `write` ceiling, and counts as a write unless it is a GET. */
    async route(route: Route, request: Request, peer: string, ceiling: Ceiling, client?: Client): Promise<Response> {
      if (ceiling !== "write") return json(403, { error: "This route needs write access to this host; your access is read-only" });
      return tracked(request.method !== "GET" && request.method !== "HEAD", async () => {
        try { return await route.handler(request, { node: opts.node, peer, ...(client ? { client } : {}) }); }
        catch (e) {
          opts.onError(e);
          return json(500, { error: "Internal Server Error" });
        }
      });
    },
    /**
     * Run the procedure for this route. `after` sees a successful result before it is sent. A `read` ceiling
     * (from the gate) refuses a write procedure before its handler runs. `login` is the owner login the gate
     * verified with a fresh whois for this call.
     */
    async dispatch(request: Request, url: URL, peer: string, after?: (procedure: Procedure, result: unknown) => void, ceiling: Ceiling = "write", login?: string, client?: Client): Promise<Response> {
      const route = `${request.method} ${url.pathname}`;
      const procedure = routes.get(route);
      if (!procedure) {
        const hint = opts.disabled?.get(route);
        return json(404, hint ? { error: "Not Found", hint } : { error: "Not Found" });
      }
      const write = !procedure.hx.readOnly;
      if (write && ceiling !== "write") {
        return json(403, { error: `${procedure.module}.${procedure.action} changes this machine; your access to this host is read-only` });
      }
      const n = write ? 1 : 0;
      // The verified login reaches only secret-access procedures, and only when the gate checked it on this call.
      const caller = procedure.hx.access === "secret" && login ? { caller: login } : {};
      return tracked(write, async () => {
        try {
          const result = await procedure.handler(await checkRequest(procedure, { url, request, node: opts.node, peer, ...caller, ...(client ? { client } : {}),
            ...(opts.audit ? { audit: opts.audit } : {}), otherWrites: () => activeWrites - n }));
          after?.(procedure, result);
          return result instanceof Response ? result : json(200, result);
        } catch (e) {
          const refused = errorResponse(e);
          if (refused) return refused;
          const status = opts.errorStatus?.(e);
          if (status) return json(status, { error: (e as Error).message });
          opts.onError(e);
          return json(500, { error: "Internal Server Error" });
        }
      });
    },
  };
}

/**
 * The core app: documents, procedures and raw routes. When some procedure or route accepts more than the host's own
 * body limit, every other request body is held to its own limit here (the listener allows the largest). Uploads and
 * raw routes are passed on as they arrive, never buffered.
 */
export function createCoreApp(opts: CoreOptions) {
  const core = hostCore(opts);
  const app = async (request: Request, peer = "", ceiling: Ceiling = "write", login?: string, client?: Client, grant?: Grant): Promise<Response> => {
    const url = new URL(request.url);
    const document = core.documents(request, url, grant, ceiling);
    if (document) return document;
    if (grant) {
      const allowed = core.limit(request.method, url.pathname, grant, ceiling);
      if (allowed instanceof Response) return allowed;
      ceiling = allowed;
    }
    const target = core.target(request.method, url.pathname);
    const limit = byteLimit(target?.maxBodyBytes);
    const tooLarge = () => json(413, { error: "Request body too large" });
    let exceeded = () => false;
    if (request.body && limit < core.maxBody) {
      if (target && ("prefix" in target || target.upload)) {
        const capped = cappedBody(request, limit);
        if (!capped) return tooLarge();
        ({ request, exceeded } = capped);
      } else {
        const bounded = await boundedBody(request, limit);
        if (!bounded) return tooLarge();
        request = bounded;
      }
    }
    const response = target && "prefix" in target ? await core.route(target, request, peer, ceiling, client)
      : await core.dispatch(request, url, peer, undefined, ceiling, login, client);
    // The handler saw its body fail; say why instead of the error it made of that.
    return exceeded() ? tooLarge() : response;
  };
  return Object.assign(app, { freshPaths: core.freshPaths, maxBody: core.maxBody,
    /** The idle timeout this request's procedure or route asks for; undefined: the host's own. */
    timeoutFor: (method: string, path: string) => {
      const target = core.target(method, path);
      if (!target) return undefined;
      return target.timeoutSeconds ?? ("prefix" in target || !(target.upload || target.download) ? undefined : TRANSFER_IDLE_TIMEOUT_SECONDS);
    } });
}

/** Log one line per request (unless `quiet` says otherwise) around the gated handler. */
export function logged(io: HostIO, gate: HostFetch, quiet?: (path: string) => boolean): HostFetch {
  return async (request, server) => {
    const started = io.now();
    const response = await gate(request, server);
    const path = new URL(request.url).pathname;
    if (!quiet?.(path)) io.log(`${request.method} ${path} ${response.status} ${io.now() - started}ms peer=${server.requestIP(request)?.address ?? "-"}`);
    return response;
  };
}

/** `fixed`: it binds the same address whatever the Tailscale one is, so it must stop before its successor starts. */
type Listener = { ip: string; server: { stop: () => void }; fixed?: boolean };

/** Runs until `signal` aborts; returns the exit code. Follows the Tailscale address: when it changes the new listener starts before the old one stops; when tailscaled goes away the stale listener is stopped and the host waits (backoff) for an address again. */
export async function followAddress(io: HostIO, signal: AbortSignal, listen: (at: Listening) => Listener): Promise<number> {
  let at = await waitForAddress(io, signal);
  if (!at) return 0;
  let current: Listener | undefined = listen(at);
  while (!signal.aborted) {
    await io.sleep(WATCH_MS, signal);
    if (signal.aborted) break;
    const st = await io.localapi.status();
    const ip = tailscaleIPv4(st);
    if (current && ip === current.ip) continue;
    if (current && ip) {
      io.log(`tailscale address changed ${current.ip} -> ${ip}`);
      try {
        if (current.fixed) current.server.stop();
        const next = listen(where(ip, st));
        if (!current.fixed) current.server.stop();
        current = next;
      } catch (e) {
        io.log(`ERROR cannot listen on ${ip}: ${e instanceof Error ? e.message : String(e)}; retrying`); // old listener stays until the next poll
        if (current.fixed) current.ip = ""; // already stopped: the next poll must listen again
      }
      continue;
    }
    if (current) {
      io.log(`tailscale address lost (${st ? st.BackendState ?? "no address" : "tailscaled not reachable"}); stopped listening on ${current.ip}`);
      current.server.stop();
      current = undefined;
    }
    at = await waitForAddress(io, signal);
    if (!at) break;
    current = listen(at);
  }
  current?.server.stop();
  return 0;
}
