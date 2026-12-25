// Test kit: an in-process fake hx host (real HTTP on 127.0.0.1:0) and a fully injected Deps.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Deps, ExecResult, Peer, SpawnOpts } from "../src/types.ts";
import type { HostFetch } from "../src/host/core.ts";

// ---- fake host ------------------------------------------------------------

export interface Hit {
  method: string;
  path: string;
  query: string;
  body: unknown;
}

export interface HostOpts {
  node: string;
  contractHash?: string;
  /** Extra operations to include beyond the standard set. */
  extraPaths?: Record<string, any>;
  modules?: ("system" | "services" | "backups" | "feed" | "media")[];
  hostname?: string;
  port?: number;
}

/** Served verbatim (odd spacing on purpose): `--json` must pass it through untouched. */
export const USAGE_RAW = `{"usedBytes":7814971392,"measured": 1699989200000,"series":[1,2,3], "mounts":[{"path":"/","freeBytes":1024},{"path":"/data","freeBytes":null}]}`;

const ok = (summary: string, extra: Record<string, unknown> = {}) => ({ summary, responses: { "200": { description: "ok" } }, ...extra });

export function buildSpec(modules: NonNullable<HostOpts["modules"]>, extra: Record<string, any> = {}) {
  const all: Record<string, Record<string, any>> = {
    system: {
      "/system/status": {
        get: ok("Show system status", { operationId: "system.status", tags: ["system"], "x-hx": { readOnly: true, scope: "system:read" } }),
      },
      "/system/usage": {
        get: ok("Show usage", {
          operationId: "system.usage",
          tags: ["system"],
          responses: {
            "200": {
              description: "ok",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      usedBytes: { type: "number", "x-hx-format": "bytes" },
                      measured: { type: "number", "x-hx-format": "epoch-ms" },
                      series: { type: "array", items: { type: "number" }, "x-hx-format": "hidden" },
                      mounts: { type: "array", items: { type: "object", properties: { path: { type: "string" }, freeBytes: { type: ["number", "null"] } } }, "x-hx-summary": ["path"] },
                    },
                  },
                },
              },
            },
          },
          "x-hx": { readOnly: true, scope: "system:read" },
        }),
      },
    },
    services: {
      "/services": {
        get: ok("List services", {
          operationId: "services.list",
          tags: ["services"],
          parameters: [
            { name: "state", in: "query", required: false, schema: { type: "string", enum: ["running", "failed"] } },
            { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 100 } },
          ],
          "x-hx": { readOnly: true, scope: "services:read" },
        }),
      },
      "/services/{name}/restart": {
        post: ok("Restart a service", {
          operationId: "services.restartUnit",
          tags: ["services"],
          parameters: [{ name: "name", in: "path", required: true, schema: { type: "string", pattern: "^[a-z0-9-]+$" } }],
          requestBody: {
            required: false,
            content: { "application/json": { schema: { type: "object", properties: { graceful: { type: "boolean" } } } } },
          },
          "x-hx": { readOnly: false, scope: "services:write" },
        }),
      },
    },
    backups: {
      "/backups/run": {
        post: ok("Start a backup", {
          operationId: "backups.run",
          tags: ["backups"],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { target: { type: "string", enum: ["nas", "offsite"] }, dryRun: { type: "boolean" } },
                  required: ["target"],
                },
              },
            },
          },
          "x-hx": { readOnly: false, scope: "backups:write", confirm: true },
        }),
      },
    },
    feed: {
      "/feed/tail": {
        get: ok("Follow a unit's log", {
          operationId: "feed.tail",
          tags: ["feed"],
          parameters: [
            { name: "unit", in: "query", required: true, schema: { type: "string", minLength: 2 } },
            { name: "lines", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 1000 } },
          ],
          responses: { "200": { description: "stream", content: { "text/event-stream": { schema: { type: "string" } } } } },
          "x-hx": { readOnly: true, scope: "feed:read" },
        }),
      },
    },
    media: {
      "/media/search": {
        get: ok("Search the library", {
          operationId: "media.search",
          tags: ["media"],
          parameters: [{ name: "q", in: "query", required: true, schema: { type: "string" } }],
          "x-hx": { readOnly: true, scope: "media:read" },
        }),
      },
    },
  };
  const paths: Record<string, any> = { ...extra };
  for (const m of modules) Object.assign(paths, all[m]);
  return { openapi: "3.1.0", info: { title: "hx", version: "1" }, paths };
}

export interface FakeHost {
  url: string;
  port: number;
  hits: Hit[];
  /** Number of times the OpenAPI document was served. */
  specFetches: () => number;
  setHash: (h: string) => void;
  stop: () => void;
}

export function startHost(opts: HostOpts): FakeHost {
  let hash = opts.contractHash ?? "hash1";
  let specFetches = 0;
  const hits: Hit[] = [];
  const modules = opts.modules ?? ["system", "services", "backups", "feed"];
  const server = Bun.serve({
    hostname: opts.hostname ?? "127.0.0.1",
    port: opts.port ?? 0,
    async fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/.well-known/hx") {
        return Response.json({ node: opts.node, version: "1.2.3", contractHash: hash, openapi: "/.well-known/hx/openapi.json" });
      }
      if (u.pathname === "/.well-known/hx/openapi.json") {
        specFetches++;
        return Response.json(buildSpec(modules, opts.extraPaths));
      }
      const body = req.method === "GET" ? undefined : await req.json().catch(() => undefined);
      hits.push({ method: req.method, path: u.pathname, query: u.search.slice(1), body });
      if (u.pathname === "/system/status") return Response.json({ node: opts.node, uptime: "3d", load: [0.1, 0.2, 0.3] });
      if (u.pathname === "/system/usage") return new Response(USAGE_RAW, { headers: { "content-type": "application/json" } });
      if (u.pathname === "/services") return Response.json([{ name: "sshd", state: "running" }, { name: "caddy", state: "failed" }]);
      if (u.pathname.endsWith("/restart")) return Response.json({ restarted: u.pathname.split("/")[2] });
      if (u.pathname === "/backups/run") {
        if ((body as any)?.target === "offsite" && !(body as any)?.confirm) return Response.json({ error: "confirm required" }, { status: 400 });
        return Response.json({ started: true, confirm: (body as any)?.confirm ?? false });
      }
      if (u.pathname === "/media/search" && u.searchParams.get("q") === "forbidden") return Response.json({ error: "forbidden by scope media:read" }, { status: 403 });
      if (u.pathname === "/media/search") return Response.json([{ title: `hit-from-${opts.node}` }]);
      if (u.pathname === "/feed/tail") {
        const enc = new TextEncoder();
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(enc.encode(`data: {"line":"one","unit":"${u.searchParams.get("unit")}"}\n\n`));
              c.enqueue(enc.encode(": keepalive\n\ndata: plain text\n\n"));
              c.enqueue(enc.encode('data: {"line":"three","type":"log"}\n\n'));
              c.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  return { url: `http://${opts.hostname ?? "127.0.0.1"}:${server.port}`, port: server.port ?? 0, hits, specFetches: () => specFetches, setHash: (h) => (hash = h), stop: () => void server.stop(true) };
}

// ---- tailscale status fixture ---------------------------------------------

export interface PeerSpec {
  name: string;
  online?: boolean;
  self?: boolean;
  ip?: string;
  tags?: string[];
  /** false: the node does not serve Tailscale SSH (advertises no SSH host keys). Default true. */
  tailscaleSsh?: boolean;
}

export function tsStatus(peers: PeerSpec[], backend = "Running") {
  const mk = (p: PeerSpec, i: number) => ({
    HostName: p.name,
    DNSName: `${p.name}.tail1234.ts.net.`,
    TailscaleIPs: [p.ip ?? `100.64.0.${i + 1}`, `fd7a:115c:a1e0::${i + 1}`],
    Online: p.online ?? true,
    OS: "linux",
    UserID: 1,
    ...(p.tags ? { Tags: p.tags } : {}),
    ...(p.tailscaleSsh === false ? {} : { sshHostKeys: [`ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA${p.name}`] }),
  });
  const self = peers.find((p) => p.self) ?? peers[0]!;
  return {
    BackendState: backend,
    Self: mk(self, peers.indexOf(self)),
    User: { "1": { LoginName: "owner@example.com" } },
    CurrentTailnet: { Name: "tail1234.ts.net" },
    Peer: Object.fromEntries(peers.filter((p) => p !== self).map((p) => [`nodekey:${p.name}`, mk(p, peers.indexOf(p))])),
  };
}

// ---- injected deps ---------------------------------------------------------

export interface Kit {
  deps: Deps;
  out: () => string;
  /** Everything written to stdout, text and raw bytes, in order. */
  stdout: () => Buffer;
  err: () => string;
  spawned: string[][];
  execed: string[][];
  asked: string[];
  home: string;
  cleanup: () => void;
  setNow: (n: number) => void;
}

export interface KitOpts {
  status?: unknown;
  /** peer name -> base URL of its fake host */
  hosts?: Record<string, string>;
  exec?: (argv: string[]) => ExecResult | undefined;
  spawn?: (argv: string[], opts: SpawnOpts) => number | undefined | Promise<number | undefined>;
  platform?: string;
  arch?: string;
  execPath?: string;
  version?: string;
  tty?: boolean;
  columns?: number;
  isRoot?: boolean;
  env?: Record<string, string>;
  promptAnswer?: boolean;
  /** Answers to free-text questions, consumed in order. */
  answers?: string[];
  hostname?: string;
  signal?: AbortSignal;
}

export function makeKit(o: KitOpts = {}): Kit {
  const home = mkdtempSync(join(tmpdir(), "hx-test-"));
  let out = "";
  const written: Buffer[] = [];
  let err = "";
  let now = 1_700_000_000_000;
  const spawned: string[][] = [];
  const execed: string[][] = [];
  const asked: string[] = [];
  const deps: Deps = {
    env: { XDG_CACHE_HOME: join(home, "cache"), SHELL: "/bin/bash", HX_NO_UPDATE_CHECK: "1", ...o.env },
    platform: o.platform ?? "linux",
    arch: o.arch ?? "x64",
    homedir: home,
    execPath: o.execPath ?? join(home, "bin", "hx"),
    version: o.version ?? "2026.01.01-aaaaaaa",
    isRoot: o.isRoot ?? false,
    tty: { stdin: o.tty ?? false, stdout: o.tty ?? false, stderr: o.tty ?? false },
    columns: o.columns,
    fetch: (url, init) => fetch(url, init),
    async exec(argv) {
      execed.push(argv);
      const custom = o.exec?.(argv);
      if (custom) return custom;
      if (argv[0] === "tailscale" && argv[1] === "status") return { code: 0, stdout: JSON.stringify(o.status), stderr: "" };
      return { code: 127, stdout: "", stderr: "not found" };
    },
    async spawn(argv, opts = {}) {
      spawned.push(argv);
      return (await o.spawn?.(argv, opts)) ?? 0;
    },
    spawnDetached: (argv) => void spawned.push(["detached", ...argv]),
    out: (s) => { out += s; written.push(Buffer.from(s)); },
    outBytes: (bytes) => void written.push(Buffer.from(bytes)),
    err: (s) => void (err += s),
    prompt: async () => o.promptAnswer ?? false,
    ask: async (q) => {
      asked.push(q);
      const a = o.answers?.shift();
      if (a === undefined) throw new Error("unexpected prompt: " + q);
      return a;
    },
    hostname: () => o.hostname ?? "",
    openUrl: async (u) => void spawned.push(["open", u]),
    now: () => now,
    signal: o.signal ?? new AbortController().signal,
    hostUrl: (peer: Peer) => o.hosts?.[peer.name] ?? "http://127.0.0.1:1",
    probeTimeoutMs: 2000,
    timeoutSignal: (ms) => AbortSignal.timeout(ms),
  };
  return {
    deps,
    out: () => out,
    stdout: () => Buffer.concat(written),
    err: () => err,
    spawned,
    execed,
    asked,
    home,
    cleanup: () => rmSync(home, { recursive: true, force: true }),
    setNow: (n) => void (now = n),
  };
}

/** The request a network client sends: with the Host it addressed. */
export function addressed(url: string | URL, init?: RequestInit) {
  const request = new Request(String(url), init);
  request.headers.set("host", new URL(url).host);
  return request;
}

/** A client on node lab whose requests reach `handler` from peer 100.64.0.2. */
export function hostClient(handler: HostFetch) {
  const kit = makeKit({ status: tsStatus([{ name: "lab", self: true }]), hosts: { lab: "http://lab.test" } });
  kit.deps.hostUrl = () => "http://100.64.0.1:7710";
  kit.deps.fetch = async (url, init) => handler(addressed(url, init), { requestIP: () => ({ address: "100.64.0.2", port: 4321 }) });
  return kit;
}

/** A public bundle minus the one intended mention of the owner: the trust root's repository URL, as a whole string literal. */
export const withoutTrustRootRepository = (bundle: string) => bundle.replaceAll('"https://github.com/HamadTheIronside/hx"', '""');
