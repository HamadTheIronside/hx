// Module `docker`: containers on this machine's Docker Engine, over its unix socket. docker.containers,
// docker.topology and docker.logs read any container (log lines redacted like the logs plugin); docker.action starts,
// stops or restarts only containers named in the host's allowlist (settings.docker.containers, empty by default),
// each after confirm: true, with one Engine call that is never retried, then one re-read of the container's state.
// Same operation ids and command flags (--id, --tail, --action) as the fleet's docker procedures, so the same client
// commands work against either host.
import { defineModule, type AuditRow, type ProcedureContext } from "@hx-exec/sdk";
import { compilePatterns, escapeControls, safeMessage } from "../logs/redact.ts";
import { realDockerDeps } from "./io.ts";

/** One Engine API call over the unix socket. */
export interface EngineCall { socket: string; method: "GET" | "POST"; path: string; signal: AbortSignal; limit: number }
/** An Engine reply: its status and body, already read within `limit` bytes. */
export interface EngineReply { status: number; body: Uint8Array }

export interface DockerDeps {
  /** One Engine call; rejects when `signal` aborts, the socket is unreachable or the body exceeds `limit`. */
  engine(call: EngineCall): Promise<EngineReply>;
  /** A fresh deadline of `ms`. */
  deadline(ms: number): AbortSignal;
  /** Milliseconds since the epoch. */
  now(): number;
}

export interface DockerSettings {
  /** Container names docker.action may start, stop or restart, exact (no leading slash). Default none. */
  containers?: string[];
  /** The Engine's unix socket, an absolute path. Default /var/run/docker.sock (rootless: /run/user/<uid>/docker.sock). */
  socket?: string;
  /** Extra regular expressions redacted from log lines, after the built-in credential patterns. */
  redact?: string[];
}

export type DockerAction = "start" | "stop" | "restart";
export const DOCKER_ACTIONS: readonly DockerAction[] = ["start", "stop", "restart"];

export const DEFAULT_SOCKET = "/var/run/docker.sock";
/** Deadline of one read (list, inspect, info, logs). */
export const READ_TIMEOUT_MS = 10_000;
/** Deadline of one container's stats sample (the Engine waits for two samples, about 1-2 s). */
export const STATS_TIMEOUT_MS = 5_000;
/** Deadline of one change: stop waits STOP_GRACE_S before killing; below the light host's 45 s idle timeout. */
export const CHANGE_TIMEOUT_MS = 30_000;
/** Seconds the Engine waits for a container to stop before it kills it (stop, restart). */
export const STOP_GRACE_S = 10;
/** Log lines per request: default and most. */
export const DEFAULT_TAIL = 100;
export const MAX_TAIL = 500;
/** Most bytes read from one Engine reply: a long container list, or 500 log lines. */
export const MAX_BODY = 4 * 1024 * 1024;

/** A container name or ID as the Engine takes it (no slash, no path tricks). */
export const CONTAINER = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/;
const FULL_ID = /^[0-9a-f]{64}$/;

class DockerError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
const fail = (status: number, message: string): never => { throw new DockerError(status, message); };

/** Validated settings (`{"settings": {"docker": {...}}}`); throws a clear Error. */
export function dockerSettings(value: unknown): { containers: string[]; socket: string; redact: RegExp[] } {
  if (value === undefined) return { containers: [], socket: DEFAULT_SOCKET, redact: [] };
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error('docker settings must be an object like {"containers": ["web"]}');
  const known = ["containers", "socket", "redact"];
  const unknown = Object.keys(value).filter((key) => !known.includes(key));
  if (unknown.length) throw new Error(`docker settings: unknown key ${unknown.join(", ")} (known: ${known.join(", ")})`);
  const { containers: raw, socket = DEFAULT_SOCKET, redact } = value as DockerSettings;
  if (typeof socket !== "string" || !socket.startsWith("/") || socket.length > 1024 || /[\0\n]/.test(socket))
    throw new Error("docker settings: socket must be an absolute path to the Engine's unix socket");
  const containers: string[] = [];
  if (raw !== undefined && !Array.isArray(raw)) throw new Error("docker settings: containers must be an array of container names");
  for (const entry of raw ?? []) {
    if (typeof entry !== "string" || !CONTAINER.test(entry)) throw new Error(`docker settings: containers entries must be exact container names, got ${JSON.stringify(entry)}`);
    if (containers.includes(entry)) throw new Error(`docker settings: containers lists ${entry} more than once`);
    containers.push(entry);
  }
  return { containers, socket, redact: compilePatterns(redact, "docker settings: redact") };
}

// Engine shapes (only the fields read).
interface EnginePort { IP?: string | null; PrivatePort?: number; PublicPort?: number | null; Type?: string }
interface EngineContainer {
  Id?: string; Names?: string[]; Image?: string; State?: string; Status?: string; Ports?: EnginePort[];
  Labels?: Record<string, string>; NetworkSettings?: { Networks?: Record<string, unknown> };
}
interface EngineStats {
  cpu_stats?: { cpu_usage?: { total_usage?: number; percpu_usage?: number[] }; system_cpu_usage?: number; online_cpus?: number };
  precpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number };
  memory_stats?: { usage?: number; limit?: number; stats?: { inactive_file?: number; file?: number } };
}
interface EngineInspect { Id?: string; Name?: string; State?: { Status?: string; Health?: { Status?: string } } }

/** CPU percent of the host's CPUs, as `docker stats` shows it. */
export function cpuPercent(s: EngineStats): number {
  const cpu = (s.cpu_stats?.cpu_usage?.total_usage ?? 0) - (s.precpu_stats?.cpu_usage?.total_usage ?? 0);
  const system = (s.cpu_stats?.system_cpu_usage ?? 0) - (s.precpu_stats?.system_cpu_usage ?? 0);
  const cpus = s.cpu_stats?.online_cpus || s.cpu_stats?.cpu_usage?.percpu_usage?.length || 1;
  if (cpu <= 0 || system <= 0) return 0;
  return Math.round((cpu / system) * cpus * 1000) / 10;
}
/** Memory in use without the page cache (cgroup v1 inactive_file, v2 file), as `docker stats` shows it. */
export function memUsed(s: EngineStats): number {
  const cache = s.memory_stats?.stats?.inactive_file ?? s.memory_stats?.stats?.file ?? 0;
  return Math.max(0, (s.memory_stats?.usage ?? 0) - cache);
}

export type Exposure = "lan" | "local" | "internal";
export type Health = "healthy" | "unhealthy" | "starting" | "none";
export function healthOf(status: string): Health {
  if (/\(healthy\)/i.test(status)) return "healthy";
  if (/\(unhealthy\)/i.test(status)) return "unhealthy";
  if (/health: starting|\(starting\)/i.test(status)) return "starting";
  return "none";
}

/** Docker's non-TTY log stream frames each chunk: [stream, 0, 0, 0, length (4 bytes BE), payload]. TTY logs are plain. */
export function demux(buf: Uint8Array): string {
  const framed = buf.length >= 8 && buf[0]! <= 2 && buf[1] === 0 && buf[2] === 0 && buf[3] === 0;
  if (!framed) return new TextDecoder().decode(buf);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const parts: Uint8Array[] = [];
  for (let i = 0; i + 8 <= buf.length;) {
    const length = view.getUint32(i + 4);
    parts.push(buf.subarray(i + 8, Math.min(buf.length, i + 8 + length)));
    i += 8 + length;
  }
  return new TextDecoder().decode(Buffer.concat(parts));
}

const string = { type: "string" } as const;
const nullableNumber = { type: ["number", "null"] } as const;
const container = { ...string, pattern: CONTAINER.source, maxLength: 255 } as const;
const exposure = { type: "string", enum: ["lan", "local", "internal"] } as const;
const read = { readOnly: true, scope: "read" } as const;
const change = { readOnly: false, scope: "actions", confirm: true } as const;
const containerList = {
  type: "object", properties: {
    engine: { type: "object", properties: { version: { type: ["string", "null"] }, running: { type: "number" }, total: { type: "number" }, images: nullableNumber } },
    containers: { type: "array", items: { type: "object", properties: {
      id: string, name: string, image: string, state: string, status: string,
      cpuPct: nullableNumber, memUsedBytes: { ...nullableNumber, "x-hx-format": "bytes" }, memLimitBytes: { ...nullableNumber, "x-hx-format": "bytes" },
      ports: { type: "array", items: { type: "number" } },
    } } },
  },
} as const;
const topology = {
  type: "object", properties: {
    host: string,
    services: { type: "array", items: { type: "object", properties: {
      id: string, name: string, state: string, status: string, image: string, project: { type: ["string", "null"] },
      networks: { type: "array", items: string },
      ports: { type: "array", items: { type: "object", properties: { public: { type: "number" }, private: nullableNumber, type: string, ip: { type: ["string", "null"] } } } },
      exposure, exposures: { type: "array", items: exposure },
      cpuPct: nullableNumber, memBytes: { ...nullableNumber, "x-hx-format": "bytes" },
      health: { type: "string", enum: ["healthy", "unhealthy", "starting", "none"] }, restarting: { type: "boolean" },
      dependsOn: { type: "array", items: string },
    } } },
    networks: { type: "array", items: { type: "object", properties: { id: string, count: { type: "number" } } } },
    counts: { type: "object", properties: { lan: { type: "number" }, local: { type: "number" }, internal: { type: "number" } } },
    totals: { type: "object", properties: { cpuPct: { type: "number" }, memBytes: { type: "number", "x-hx-format": "bytes" }, running: { type: "number" }, unhealthy: { type: "number" } } },
    generatedAt: string,
  },
} as const;

/** One printable line of the Engine's error message. */
const engineMessage = (body: Uint8Array) => {
  const text = new TextDecoder().decode(body);
  let message = text;
  try { const parsed = JSON.parse(text) as { message?: unknown }; if (typeof parsed?.message === "string") message = parsed.message; } catch { /* plain text */ }
  return escapeControls(message.split("\n").map((line) => line.trim()).find(Boolean) ?? "").slice(0, 200);
};

export function dockerModule(deps: DockerDeps, settings?: unknown) {
  const { containers: allowlist, socket, redact } = dockerSettings(settings);
  const allowed = new Set(allowlist);

  /** One Engine call within `ms`; unreachable is 503, a deadline 504. */
  async function engine(method: "GET" | "POST", path: string, signal: AbortSignal, ms: number, what: string, after = ""): Promise<EngineReply> {
    const deadline = deps.deadline(ms);
    try { return await deps.engine({ socket, method, path, signal: AbortSignal.any([signal, deadline]), limit: MAX_BODY }); }
    catch (error) {
      if (signal.aborted) throw error;
      if (deadline.aborted) return fail(504, `${what} timed out after ${ms / 1000} s${after}`);
      const reason = error instanceof Error ? error.message : String(error);
      if (/limit exceeded/.test(reason)) return fail(502, `${what}: the Engine's reply is larger than ${MAX_BODY / 1024 / 1024} MiB`);
      const denied = /EACCES|permission denied/i.test(reason);
      return fail(503, denied
        ? `cannot open the Docker socket ${socket}: permission denied; hx host must run as root or in the docker group`
        : `cannot reach the Docker Engine at ${socket}; is Docker running? (set "settings": {"docker": {"socket": "..."}} for another socket)`);
    }
  }
  async function getJson<T>(path: string, signal: AbortSignal, what: string): Promise<T> {
    const reply = await engine("GET", path, signal, READ_TIMEOUT_MS, what);
    if (reply.status !== 200) return fail(502, `${what} failed (Engine ${reply.status}): ${engineMessage(reply.body)}`);
    try { return JSON.parse(new TextDecoder().decode(reply.body)) as T; } catch { return fail(502, `${what} returned unrecognised output`); }
  }

  /** The container list and one stats sample per running container (a container whose sample fails shows null). */
  async function sample(signal: AbortSignal) {
    const listed = await getJson<EngineContainer[]>("/containers/json?all=1", signal, "docker container list");
    if (!Array.isArray(listed)) return fail(502, "docker container list returned unrecognised output");
    const stats = new Map<string, { cpuPct: number; memUsedBytes: number; memLimitBytes: number | null }>();
    await Promise.all(listed.filter((c) => c.State === "running" && FULL_ID.test(c.Id ?? "")).map(async (c) => {
      const deadline = deps.deadline(STATS_TIMEOUT_MS);
      try {
        const reply = await deps.engine({ socket, method: "GET", path: `/containers/${c.Id}/stats?stream=false`, signal: AbortSignal.any([signal, deadline]), limit: 256 * 1024 });
        if (reply.status !== 200) return;
        const s = JSON.parse(new TextDecoder().decode(reply.body)) as EngineStats;
        stats.set(c.Id!, { cpuPct: cpuPercent(s), memUsedBytes: memUsed(s), memLimitBytes: s.memory_stats?.limit ?? null });
      } catch { if (signal.aborted) throw signal.reason; /* stats unavailable for this container */ }
    }));
    return { listed, stats };
  }
  const nameOf = (c: EngineContainer) => (c.Names?.[0] ?? "").replace(/^\//, "");

  async function containers(signal: AbortSignal) {
    const [{ listed, stats }, info, version] = await Promise.all([
      sample(signal),
      getJson<{ ContainersRunning?: number; Containers?: number; Images?: number }>("/info", signal, "docker info").catch(() => null),
      getJson<{ Version?: string }>("/version", signal, "docker version").catch(() => null),
    ]);
    const items = listed.map((c) => {
      const st = c.State === "running" ? stats.get(c.Id ?? "") : undefined;
      return {
        id: (c.Id ?? "").slice(0, 12), name: nameOf(c), image: c.Image ?? "", state: c.State ?? "unknown", status: c.Status ?? "",
        cpuPct: st?.cpuPct ?? null, memUsedBytes: st?.memUsedBytes ?? null, memLimitBytes: st?.memLimitBytes ?? null,
        ports: [...new Set((c.Ports ?? []).flatMap((p) => typeof p.PublicPort === "number" ? [p.PublicPort] : []))].sort((a, b) => a - b),
      };
    }).sort((a, b) => a.state === b.state ? a.name.localeCompare(b.name) : a.state === "running" ? -1 : b.state === "running" ? 1 : a.name.localeCompare(b.name));
    return {
      engine: { version: typeof version?.Version === "string" ? version.Version : null,
        running: info?.ContainersRunning ?? items.filter((i) => i.state === "running").length,
        total: info?.Containers ?? items.length, images: info?.Images ?? null },
      containers: items,
    };
  }

  async function topologyOf(node: string, signal: AbortSignal) {
    const { listed, stats } = await sample(signal);
    // compose project/service -> container name, to resolve depends_on service names.
    const byService = new Map<string, string>();
    for (const c of listed) {
      const project = c.Labels?.["com.docker.compose.project"], service = c.Labels?.["com.docker.compose.service"];
      if (project && service) byService.set(`${project}/${service}`, nameOf(c));
    }
    const services = listed.map((c) => {
      const name = nameOf(c), status = c.Status ?? "";
      const published = (c.Ports ?? []).filter((p) => typeof p.PublicPort === "number");
      const exposures: Exposure[] = [];
      if (published.some((p) => !!p.IP && p.IP !== "127.0.0.1" && p.IP !== "::1")) exposures.push("lan");
      if (published.some((p) => p.IP === "127.0.0.1" || p.IP === "::1")) exposures.push("local");
      if (!exposures.length) exposures.push("internal");
      // One entry per published port and protocol: the first binding (IPv4 before its IPv6 twin).
      const byPort = new Map<string, { public: number; private: number | null; type: string; ip: string | null }>();
      for (const p of published) {
        const key = `${p.PublicPort}/${p.Type ?? "tcp"}`;
        if (!byPort.has(key)) byPort.set(key, { public: p.PublicPort as number, private: p.PrivatePort ?? null, type: p.Type ?? "tcp", ip: p.IP ?? null });
      }
      const ports = [...byPort.values()].sort((a, b) => a.public - b.public || a.type.localeCompare(b.type));
      const project = c.Labels?.["com.docker.compose.project"] ?? null;
      const dependsOn = (c.Labels?.["com.docker.compose.depends_on"] ?? "").split(",")
        .map((entry) => entry.split(":")[0]?.trim()).filter((s): s is string => !!s)
        .map((service) => byService.get(`${project}/${service}`)).filter((n): n is string => !!n && n !== name);
      const st = c.State === "running" ? stats.get(c.Id ?? "") : undefined;
      return {
        id: (c.Id ?? "").slice(0, 12), name, state: c.State ?? "unknown", status, image: (c.Image ?? "").split("@")[0]!, project,
        networks: Object.keys(c.NetworkSettings?.Networks ?? {}).sort(), ports, exposure: exposures[0]!, exposures,
        cpuPct: st?.cpuPct ?? null, memBytes: st?.memUsedBytes ?? null, health: healthOf(status), restarting: c.State === "restarting",
        dependsOn: [...new Set(dependsOn)].sort(),
      };
    }).filter((s) => s.name).sort((a, b) => a.name.localeCompare(b.name));
    const networks = [...new Set(services.flatMap((s) => s.networks))].sort()
      .map((id) => ({ id, count: services.filter((s) => s.networks.includes(id)).length }));
    const counts: Record<Exposure, number> = { lan: 0, local: 0, internal: 0 };
    for (const s of services) counts[s.exposure]++;
    return {
      host: node, services, networks, counts,
      totals: {
        cpuPct: Math.round(services.reduce((sum, s) => sum + (s.cpuPct ?? 0), 0) * 10) / 10,
        memBytes: services.reduce((sum, s) => sum + (s.memBytes ?? 0), 0),
        running: services.filter((s) => s.state === "running").length,
        unhealthy: services.filter((s) => s.health === "unhealthy" || s.restarting).length,
      },
      generatedAt: new Date(deps.now()).toISOString(),
    };
  }

  /** The container's full ID, name and state; 404 when the Engine has none by that name or ID. */
  async function inspect(id: string, signal: AbortSignal) {
    const reply = await engine("GET", `/containers/${id}/json`, signal, READ_TIMEOUT_MS, `docker inspect ${id}`);
    if (reply.status === 404) return fail(404, `container ${id} not found`);
    if (reply.status !== 200) return fail(502, `docker inspect ${id} failed (Engine ${reply.status}): ${engineMessage(reply.body)}`);
    let body: EngineInspect;
    try { body = JSON.parse(new TextDecoder().decode(reply.body)) as EngineInspect; } catch { return fail(502, `docker inspect ${id} returned unrecognised output`); }
    const name = (body.Name ?? "").replace(/^\//, "");
    if (!FULL_ID.test(body.Id ?? "") || !CONTAINER.test(name)) return fail(502, `docker inspect ${id} returned an unrecognised container`);
    return { id: body.Id!, name, state: body.State?.Status ?? "unknown", health: body.State?.Health?.Status ?? "none" };
  }

  async function logs(id: string, tailText: string | undefined, signal: AbortSignal) {
    const tail = tailText === undefined ? DEFAULT_TAIL : /^[0-9]{1,4}$/.test(tailText) ? Number(tailText) : NaN;
    if (!(tail >= 1 && tail <= MAX_TAIL)) fail(400, `tail must be a number of lines from 1 to ${MAX_TAIL}`);
    const reply = await engine("GET", `/containers/${id}/logs?stdout=1&stderr=1&tail=${tail}`, signal, READ_TIMEOUT_MS, `docker logs ${id}`);
    if (reply.status === 404) return fail(404, `container ${id} not found`);
    if (reply.status !== 200) return fail(502, `docker logs ${id} failed (Engine ${reply.status}): ${engineMessage(reply.body)}`);
    const lines = demux(reply.body).split("\n").map((line) => line.replace(/\r$/, "")).filter((line) => line.trim().length > 0);
    return { lines: lines.slice(-tail).map((line) => safeMessage(line, redact)) };
  }

  async function act(ctx: ProcedureContext) {
    const { request } = ctx;
    if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") fail(400, "Expected a JSON body");
    const input: unknown = await request.json().catch(() => undefined);
    if (!input || typeof input !== "object" || Array.isArray(input)) return fail(400, "Expected {id, action, confirm: true}");
    const body = input as Record<string, unknown>;
    const extra = Object.keys(body).find((key) => !["id", "action", "confirm"].includes(key));
    if (extra !== undefined) fail(400, `unknown field "${extra}" (expected id, action and confirm)`);
    if (typeof body.id !== "string" || !CONTAINER.test(body.id)) fail(400, "Invalid container name or ID");
    if (!DOCKER_ACTIONS.includes(body.action as DockerAction)) fail(400, `action must be one of ${DOCKER_ACTIONS.join(", ")}`);
    if (body.confirm !== true) fail(400, "Confirm the change first (pass --yes, or confirm: true)");
    const [id, action] = [body.id as string, body.action as DockerAction];
    const hint = `add it to "settings": {"docker": {"containers": [...]}} in this host's config and restart hx host`;
    if (!allowed.size) fail(403, `container ${id} is not in docker's allowlist; ${hint}`);
    const before = await inspect(id, request.signal);
    if (!allowed.has(before.name)) fail(403, `container ${before.name} is not in docker's allowlist; ${hint}`);

    const row: AuditRow = { procedure: "docker.action", peer: ctx.peer, container: before.name, action };
    if (ctx.audit) {
      try { await ctx.audit({ ...row, outcome: "attempted" }); }
      catch { return fail(503, "The change could not be audited; nothing changed"); }
    }
    const query = action === "start" ? "" : `?t=${STOP_GRACE_S}`;
    let reply: EngineReply;
    try {
      reply = await engine("POST", `/containers/${before.id}/${action}${query}`, request.signal, CHANGE_TIMEOUT_MS, `docker ${action} ${before.name}`,
        "; the Engine may still be working: check docker containers before trying again");
    } catch (error) {
      await ctx.audit?.({ ...row, outcome: "failed", reason: error instanceof Error ? error.message.slice(0, 200) : "error" }).catch(() => {});
      throw error;
    }
    // 204: done; 304: already in that state.
    if (reply.status !== 204 && reply.status !== 304) {
      const why = engineMessage(reply.body);
      await ctx.audit?.({ ...row, outcome: "failed", reason: `Engine ${reply.status}` }).catch(() => {});
      if (reply.status === 404) fail(404, `container ${before.name} not found (${why})`);
      fail(502, `docker ${action} ${before.name} failed (Engine ${reply.status})${why ? `: ${why}` : ""}`);
    }
    await ctx.audit?.({ ...row, outcome: reply.status === 304 ? "unchanged" : "done" }).catch(() => {});
    // One re-read, never a retry: report what the container looks like now.
    const after = await inspect(before.id, request.signal).catch(() => undefined);
    return { ok: true as const, id: before.id.slice(0, 12), name: before.name, action, changed: reply.status === 204,
      ...(after ? { state: after.state, health: after.health } : {}) };
  }

  // Client mistakes and Engine refusals come back with a status and a message; anything else is the host's 500.
  const answer = async <T>(work: () => Promise<T>): Promise<T | Response> => {
    try { return await work(); }
    catch (error) {
      if (error instanceof DockerError) return Response.json({ error: error.message }, { status: error.status });
      throw error;
    }
  };
  const one = (url: URL, key: string) => {
    const values = url.searchParams.getAll(key);
    return values.length > 1 ? fail(400, `Repeated ${key}`) : values[0];
  };
  const containerId = (url: URL) => {
    const id = one(url, "id");
    return id !== undefined && CONTAINER.test(id) ? id : fail(400, "Invalid container name or ID");
  };

  return defineModule("docker", [
    { action: "containers", method: "GET", path: "/docker/containers", summary: "Containers with live CPU, memory and published ports", hx: read,
      response: containerList, handler: ({ request }) => answer(() => containers(request.signal)) },
    { action: "topology", method: "GET", path: "/docker/topology", summary: "Services, networks, published ports and how each is exposed", hx: read,
      response: topology, handler: ({ node, request }) => answer(() => topologyOf(node, request.signal)) },
    { action: "logs", method: "GET", path: "/docker/logs", summary: "Tail of a container log, credentials redacted", hx: read,
      query: { id: container, tail: { ...string, pattern: "^[0-9]{1,4}$" } }, requiredQuery: ["id"],
      response: { type: "object", properties: { lines: { type: "array", items: string } } },
      handler: ({ url, request }) => answer(() => logs(containerId(url), one(url, "tail"), request.signal)) },
    { action: "action", method: "POST", path: "/docker/action", summary: "Start, stop or restart a container in this host's allowlist", hx: change,
      body: { type: "object", properties: { id: container, action: { type: "string", enum: [...DOCKER_ACTIONS] }, confirm: { type: "boolean" } }, required: ["id", "action"] },
      response: { type: "object", properties: { ok: { type: "boolean" }, id: string, name: string, action: string, changed: { type: "boolean" }, state: string, health: string } },
      handler: (ctx) => answer(() => act(ctx)) },
  ]);
}

/** Loading this file by path (`{"modules": [".../docker/index.ts"]}`) serves the module on the default socket with no
 * container allowed to change. */
export const procedures = dockerModule(realDockerDeps());
