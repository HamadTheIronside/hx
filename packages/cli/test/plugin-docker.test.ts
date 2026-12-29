import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { testHost } from "@hx-exec/sdk";
import type { AuditRow, Procedure } from "@hx-exec/sdk";
import { officialPlugins } from "../src/host/plugins.ts";
import { CHANGE_TIMEOUT_MS, DEFAULT_SOCKET, READ_TIMEOUT_MS, STATS_TIMEOUT_MS, cpuPercent, demux, dockerPlugin, dockerSettings, type DockerDeps, type EngineCall, type EngineReply } from "../plugins/docker/index.ts";
import { engineFetch } from "../plugins/docker/io.ts";

const WEB = "a".repeat(64);
const DB = "b".repeat(64);
const OLD = "c".repeat(64);
const json = (value: unknown, status = 200): EngineReply => ({ status, body: new TextEncoder().encode(JSON.stringify(value)) });
const empty = (status: number): EngineReply => ({ status, body: new Uint8Array() });
const inspected = (id: string, name: string, status = "running") => json({ Id: id, Name: `/${name}`, State: { Status: status, Health: { Status: "healthy" } } });
const stats = (cpu: number) => json({
  cpu_stats: { cpu_usage: { total_usage: 1000 + cpu }, system_cpu_usage: 100_000, online_cpus: 4 },
  precpu_stats: { cpu_usage: { total_usage: 1000 }, system_cpu_usage: 90_000 },
  memory_stats: { usage: 300, limit: 1000, stats: { inactive_file: 100 } },
});
/** A framed (non-TTY) log stream: [stream, 0, 0, 0, length BE, payload] per chunk. */
const framed = (...chunks: [1 | 2, string][]) => Buffer.concat(chunks.map(([stream, text]) => {
  const payload = Buffer.from(text);
  const head = Buffer.from([stream, 0, 0, 0, 0, 0, 0, 0]);
  head.writeUInt32BE(payload.length, 4);
  return Buffer.concat([head, payload]);
}));

const listed = [
  { Id: DB, Names: ["/db"], Image: "postgres:16@sha256:" + "d".repeat(64), State: "running", Status: "Up 2 hours (healthy)",
    Ports: [{ IP: "127.0.0.1", PrivatePort: 5432, PublicPort: 5432, Type: "tcp" }],
    Labels: { "com.docker.compose.project": "app", "com.docker.compose.service": "db" }, NetworkSettings: { Networks: { app_default: {} } } },
  { Id: OLD, Names: ["/old"], Image: "busybox", State: "exited", Status: "Exited (0) 2 days ago", Ports: [], NetworkSettings: { Networks: { bridge: {} } } },
  { Id: WEB, Names: ["/web"], Image: "nginx:1", State: "running", Status: "Up 2 hours",
    Ports: [{ IP: "0.0.0.0", PrivatePort: 80, PublicPort: 8080, Type: "tcp" }, { IP: "::", PrivatePort: 80, PublicPort: 8080, Type: "tcp" }, { PrivatePort: 443, Type: "tcp" }],
    Labels: { "com.docker.compose.project": "app", "com.docker.compose.service": "web", "com.docker.compose.depends_on": "db:service_healthy:false,ghost:service_started:false" },
    NetworkSettings: { Networks: { app_default: {}, bridge: {} } } },
];

type Script = (call: EngineCall) => EngineReply | Promise<EngineReply>;
/** An Engine that answers the container list, info, version and stats, then `rest` for anything else. */
const engine = (rest: Script = () => empty(500)): Script => (call) => {
  if (call.path === "/containers/json?all=1") return json(listed);
  if (call.path === "/info") return json({ ContainersRunning: 2, Containers: 3, Images: 7 });
  if (call.path === "/version") return json({ Version: "27.3.1" });
  if (call.path === `/containers/${WEB}/stats?stream=false`) return stats(50);
  if (call.path === `/containers/${DB}/stats?stream=false`) return empty(500);
  return rest(call);
};

/** The plugin over a scripted Engine: every call recorded, every deadline a controller the script may fire. */
function fixture(script: Script, settings?: unknown) {
  const calls: string[] = [];
  const deadlines: { ms: number; controller: AbortController }[] = [];
  const audit: AuditRow[] = [];
  const deps: DockerDeps = {
    engine: async (call) => { calls.push(`${call.method} ${call.path}`); return script(call); },
    deadline: (ms) => { const controller = new AbortController(); deadlines.push({ ms, controller }); return controller.signal; },
    now: () => 1_700_000_000_000,
  };
  const procs = dockerPlugin(deps, settings) as Procedure[];
  const by = (action: string) => procs.find((p) => p.action === action)!;
  const host = (sink: false | ((row: AuditRow) => Promise<void>) = async row => { audit.push(row); }) =>
    testHost(procs, { node: "server", peer: "100.64.0.2", audit: sink });
  const get = (action: string, query = "") => host().fetch(new Request(`http://local${by(action).path}${query ? `?${query}` : ""}`));
  const post = (body: unknown, o: { type?: string; sink?: false | ((row: AuditRow) => Promise<void>) } = {}) => host(o.sink).fetch(new Request(
    "http://local/docker/action", { method: "POST", headers: { "content-type": o.type ?? "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) }));
  return { calls, deadlines, audit, get, post };
}
const error = async (r: Response) => ((await r.json()) as { error: string }).error;

describe("docker settings", () => {
  test("defaults: no container may change, the default socket, no extra patterns", () => {
    expect(dockerSettings(undefined)).toEqual({ containers: [], socket: DEFAULT_SOCKET, redact: [] });
    expect(dockerSettings({ containers: ["web", "db-1"], socket: "/run/user/1000/docker.sock" }))
      .toMatchObject({ containers: ["web", "db-1"], socket: "/run/user/1000/docker.sock" });
    expect(dockerSettings({ redact: ["acct-[0-9]{6}"] }).redact).toHaveLength(1);
  });

  test.each([
    [[], "docker settings must be an object"],
    [{ container: ["web"] }, "unknown key container (known: containers, socket, redact)"],
    [{ containers: "web" }, "containers must be an array"],
    [{ containers: ["/web"] }, 'got "/web"'],
    [{ containers: ["we b"] }, 'got "we b"'],
    [{ containers: ["web", "web"] }, "lists web more than once"],
    [{ socket: "docker.sock" }, "socket must be an absolute path"],
    [{ redact: ["(a+)+"] }, "docker settings: redact[0]"],
  ])("%j is refused at host start", (value, message) => {
    expect(() => dockerSettings(value)).toThrow(message);
    expect(() => officialPlugins.docker.procedures(value as never)).toThrow(message);
  });
});

describe("docker reads (unrestricted)", () => {
  test("containers: every container, running first, one stats sample per running container, engine counts", async () => {
    const f = fixture(engine());
    const reply = await f.get("containers");
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({
      engine: { version: "27.3.1", running: 2, total: 3, images: 7 },
      containers: [
        { id: DB.slice(0, 12), name: "db", image: "postgres:16@sha256:" + "d".repeat(64), state: "running", status: "Up 2 hours (healthy)",
          cpuPct: null, memUsedBytes: null, memLimitBytes: null, ports: [5432] },
        { id: WEB.slice(0, 12), name: "web", image: "nginx:1", state: "running", status: "Up 2 hours", cpuPct: 2, memUsedBytes: 200, memLimitBytes: 1000, ports: [8080] },
        { id: OLD.slice(0, 12), name: "old", image: "busybox", state: "exited", status: "Exited (0) 2 days ago", cpuPct: null, memUsedBytes: null, memLimitBytes: null, ports: [] },
      ],
    });
    expect(f.calls.sort()).toEqual(["GET /containers/json?all=1", `GET /containers/${DB}/stats?stream=false`, `GET /containers/${WEB}/stats?stream=false`,
      "GET /info", "GET /version"].sort());
    expect(f.deadlines.map((d) => d.ms).sort()).toEqual([READ_TIMEOUT_MS, READ_TIMEOUT_MS, READ_TIMEOUT_MS, STATS_TIMEOUT_MS, STATS_TIMEOUT_MS].sort());
  });

  test("a stats sample past its deadline shows null; the list is still served", async () => {
    const f = fixture((call) => call.path === `/containers/${WEB}/stats?stream=false`
      ? new Promise<EngineReply>((_, reject) => call.signal.addEventListener("abort", () => reject(call.signal.reason)))
      : engine()(call));
    const pending = f.get("containers");
    while (!f.calls.includes(`GET /containers/${WEB}/stats?stream=false`)) await Promise.resolve();
    for (const d of f.deadlines.filter((d) => d.ms === STATS_TIMEOUT_MS)) d.controller.abort();
    const body = await (await pending).json() as { containers: { name: string; cpuPct: number | null }[] };
    expect(body.containers.find((c) => c.name === "web")!.cpuPct).toBeNull();
  });

  test("topology: exposure from port bindings, networks, compose depends_on, health and totals; no hostnames", async () => {
    const reply = await fixture(engine()).get("topology");
    const body = await reply.json() as { host: string; services: Record<string, unknown>[]; networks: unknown; counts: unknown; totals: unknown; generatedAt: string };
    expect(body.host).toBe("server");
    expect(body.services.map((s) => [s.name, s.exposure, s.exposures, s.health, s.dependsOn, s.project])).toEqual([
      ["db", "local", ["local"], "healthy", [], "app"],
      ["old", "internal", ["internal"], "none", [], null],
      ["web", "lan", ["lan"], "none", ["db"], "app"],
    ]);
    expect(body.services[2]).toMatchObject({ image: "nginx:1", networks: ["app_default", "bridge"], cpuPct: 2, memBytes: 200,
      ports: [{ public: 8080, private: 80, type: "tcp", ip: "0.0.0.0" }] });
    expect(body.services[0]).toMatchObject({ image: "postgres:16" });
    expect(body.networks).toEqual([{ id: "app_default", count: 2 }, { id: "bridge", count: 2 }]);
    expect(body.counts).toEqual({ lan: 1, local: 1, internal: 1 });
    expect(body.totals).toEqual({ cpuPct: 2, memBytes: 200, running: 2, unhealthy: 0 });
    expect(body.generatedAt).toBe("2023-11-14T22:13:20.000Z");
  });

  test("logs: framed and TTY streams, the last `tail` lines, redacted and escaped", async () => {
    const stream = framed([1, "GET / 200\nAuthorization: Bearer abcdefgh12345678\n"], [2, "db password=hunter2 \u001b[2Jok\r\n"], [1, "acct-123456 paid\n"]);
    const f = fixture((call) => call.path.startsWith(`/containers/web/logs`) ? { status: 200, body: stream } : empty(404), { redact: ["acct-[0-9]{6}"] });
    const reply = await f.get("logs", "id=web&tail=50");
    expect(await reply.json()).toEqual({ lines: ["GET / 200", "Authorization: Bearer [redacted]", "db password=[redacted] \\u001b[2Jok", "[redacted] paid"] });
    expect(f.calls).toEqual(["GET /containers/web/logs?stdout=1&stderr=1&tail=50"]);
    const tty = fixture(() => ({ status: 200, body: new TextEncoder().encode("one\ntwo\n") }));
    expect(await (await tty.get("logs", "id=web")).json()).toEqual({ lines: ["one", "two"] });
    expect(tty.calls).toEqual(["GET /containers/web/logs?stdout=1&stderr=1&tail=100"]);
    expect(demux(framed([1, "x"], [2, "y"]))).toBe("xy");
  });

  test("logs: invalid id or tail is 400 before any Engine call; an unknown container 404", async () => {
    const f = fixture(() => json({ message: "No such container: ghost" }, 404));
    for (const query of ["", "id=", "id=../etc", "id=a%2Fb", "id=-rf", "id=web&id=db", "id=web&tail=0", "id=web&tail=501", "id=web&tail=1e2"])
      expect((await f.get("logs", query)).status).toBe(400);
    expect(f.calls).toEqual([]);
    const missing = await f.get("logs", "id=ghost");
    expect(missing.status).toBe(404);
    expect(await error(missing)).toBe("container ghost not found");
  });

  test("an unreachable Engine is 503 with a hint; a read past its deadline 504; bad output 502", async () => {
    const down = fixture(() => { throw new Error("connect ENOENT /var/run/docker.sock"); });
    const reply = await down.get("containers");
    expect(reply.status).toBe(503);
    expect(await error(reply)).toContain("cannot reach the Docker Engine at /var/run/docker.sock");
    const denied = fixture(() => { throw new Error("connect EACCES /var/run/docker.sock"); });
    expect(await error(await denied.get("topology"))).toContain("permission denied; hx host must run as root or in the docker group");
    const hung = fixture((call) => new Promise<EngineReply>((_, reject) => call.signal.addEventListener("abort", () => reject(call.signal.reason))));
    const pending = hung.get("logs", "id=web");
    while (!hung.deadlines.length) await Promise.resolve();
    hung.deadlines[0]!.controller.abort();
    const timedOut = await pending;
    expect(timedOut.status).toBe(504);
    expect(await error(timedOut)).toBe("docker logs web timed out after 10 s");
    expect((await fixture(() => json({ not: "a list" })).get("containers")).status).toBe(502);
    expect((await fixture(() => ({ status: 200, body: new TextEncoder().encode("<html>") })).get("containers")).status).toBe(502);
  });

  test("cpu percent matches docker stats", () => {
    expect(cpuPercent({ cpu_stats: { cpu_usage: { total_usage: 200 }, system_cpu_usage: 2000, online_cpus: 2 },
      precpu_stats: { cpu_usage: { total_usage: 100 }, system_cpu_usage: 1000 } })).toBe(20);
    expect(cpuPercent({})).toBe(0);
  });
});

describe("docker action", () => {
  test("the default empty allowlist refuses every action with 403 naming the setting, before any Engine call", async () => {
    const f = fixture(() => inspected(WEB, "web"));
    for (const action of ["start", "stop", "restart"]) {
      const reply = await f.post({ id: "web", action, confirm: true });
      expect(reply.status).toBe(403);
      expect(await error(reply)).toBe('container web is not in docker\'s allowlist; add it to "settings": {"docker": {"containers": [...]}} in this host\'s config and restart hx host');
    }
    expect(f.calls).toEqual([]);
    expect(f.audit).toEqual([]);
  });

  test("the allowlist is checked against the inspected name, so an ID cannot slip past it", async () => {
    const f = fixture((call) => call.path === "/containers/bbbbbbbbbbbb/json" ? inspected(DB, "db") : empty(500), { containers: ["web"] });
    const reply = await f.post({ id: "bbbbbbbbbbbb", action: "stop", confirm: true });
    expect(reply.status).toBe(403);
    expect(await error(reply)).toContain("container db is not in docker's allowlist");
    expect(f.calls).toEqual(["GET /containers/bbbbbbbbbbbb/json"]);
  });

  test("actions need a JSON body with a valid id, a known action and confirm: true (400), before anything else", async () => {
    const f = fixture(() => inspected(WEB, "web"), { containers: ["web"] });
    const cases: [unknown, string?][] = [
      [{ id: "web", action: "restart" }], [{ id: "web", action: "restart", confirm: false }], [{ id: "web", action: "restart", confirm: "true" }],
      [{ id: "web", action: "kill", confirm: true }], [{ id: "web", action: "restart", confirm: true, force: true }], [{ id: "../x", action: "stop", confirm: true }],
      [{ action: "stop", confirm: true }], ["not json"], [[1]], [{ id: "web", action: "stop", confirm: true }, "text/plain"],
    ];
    for (const [body, type] of cases) expect((await f.post(body, type ? { type } : {})).status).toBe(400);
    expect(await error(await f.post({ id: "web", action: "stop" }))).toBe("Confirm the change first (pass --yes, or confirm: true)");
    expect(f.calls).toEqual([]);
  });

  test("restart: inspect, one POST to the full ID with a stop grace, one re-read; audited before the call", async () => {
    const f = fixture((call) => call.method === "POST" ? empty(204) : inspected(WEB, "web"), { containers: ["web"] });
    const reply = await f.post({ id: "web", action: "restart", confirm: true });
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ ok: true, id: WEB.slice(0, 12), name: "web", action: "restart", changed: true, state: "running", health: "healthy" });
    expect(f.calls).toEqual(["GET /containers/web/json", `POST /containers/${WEB}/restart?t=10`, `GET /containers/${WEB}/json`]);
    expect(f.deadlines.map((d) => d.ms)).toEqual([READ_TIMEOUT_MS, CHANGE_TIMEOUT_MS, READ_TIMEOUT_MS]);
    expect(f.audit).toEqual([
      { procedure: "docker.action", peer: "100.64.0.2", container: "web", action: "restart", outcome: "attempted" },
      { procedure: "docker.action", peer: "100.64.0.2", container: "web", action: "restart", outcome: "done" },
    ]);
    const start = fixture((call) => call.method === "POST" ? empty(304) : inspected(WEB, "web"), { containers: ["web"] });
    expect(await (await start.post({ id: "web", action: "start", confirm: true }, { sink: false })).json()).toMatchObject({ changed: false, state: "running" });
    expect(start.calls[1]).toBe(`POST /containers/${WEB}/start`);
  });

  test("an audit sink that cannot record refuses the change before the Engine call", async () => {
    const f = fixture((call) => call.method === "POST" ? empty(204) : inspected(WEB, "web"), { containers: ["web"] });
    const reply = await f.post({ id: "web", action: "stop", confirm: true }, { sink: async () => { throw new Error("disk full"); } });
    expect(reply.status).toBe(503);
    expect(f.calls.filter((c) => c.startsWith("POST"))).toEqual([]);
  });

  test("errors map to clear statuses: unknown 404, Engine failure 502, deadline 504; never retried", async () => {
    const absent = fixture(() => json({ message: "No such container: ghost" }, 404), { containers: ["ghost"] });
    expect((await absent.post({ id: "ghost", action: "start", confirm: true })).status).toBe(404);
    expect(absent.calls).toEqual(["GET /containers/ghost/json"]);

    const broken = fixture((call) => call.method === "POST" ? json({ message: "driver failed programming external connectivity\u001b[2J\nmore" }, 500) : inspected(WEB, "web"), { containers: ["web"] });
    const failed = await broken.post({ id: "web", action: "start", confirm: true });
    expect(failed.status).toBe(502);
    expect(await error(failed)).toBe("docker start web failed (Engine 500): driver failed programming external connectivity\\u001b[2J");
    expect(broken.audit.map((r) => r.outcome)).toEqual(["attempted", "failed"]);
    expect(broken.calls.filter((c) => c.startsWith("POST"))).toHaveLength(1);

    const slow = fixture((call) => call.method === "GET" ? inspected(WEB, "web")
      : new Promise<EngineReply>((_, reject) => call.signal.addEventListener("abort", () => reject(call.signal.reason))), { containers: ["web"] });
    const pending = slow.post({ id: "web", action: "stop", confirm: true });
    while (slow.calls.length < 2) await Promise.resolve();
    slow.deadlines[1]!.controller.abort();
    const timedOut = await pending;
    expect(timedOut.status).toBe(504);
    expect(await error(timedOut)).toBe("docker stop web timed out after 30 s; the Engine may still be working: check docker containers before trying again");
    expect(slow.calls).toHaveLength(2);
    expect(slow.audit.map((r) => r.outcome)).toEqual(["attempted", "failed"]);
  });
});

describe("docker real Engine client", () => {
  test("talks HTTP over the unix socket; a body past the limit fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hx-docker-"));
    const socket = join(dir, "engine.sock");
    const seen: string[] = [];
    const server = Bun.serve({ unix: socket, fetch: (request) => {
      const url = new URL(request.url);
      seen.push(`${request.method} ${url.pathname}${url.search}`);
      return url.pathname === "/big" ? new Response("x".repeat(2048)) : Response.json({ Version: "27.3.1" });
    } });
    try {
      const reply = await engineFetch({ socket, method: "GET", path: "/version", signal: AbortSignal.timeout(10_000), limit: 1024 });
      expect(reply.status).toBe(200);
      expect(JSON.parse(new TextDecoder().decode(reply.body))).toEqual({ Version: "27.3.1" });
      await expect(engineFetch({ socket, method: "GET", path: "/big", signal: AbortSignal.timeout(10_000), limit: 1024 })).rejects.toThrow("limit exceeded");
      expect(seen).toEqual(["GET /version", "GET /big"]);
      await expect(engineFetch({ socket: join(dir, "missing.sock"), method: "GET", path: "/version", signal: AbortSignal.timeout(10_000), limit: 1024 })).rejects.toThrow();
    } finally {
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
