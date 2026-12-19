// Public client command table against an in-process two-node fixture (lab, shed) serving one SDK plugin.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { defineModule, ProcedureError, type Procedure } from "@hx-exec/sdk";
import { createCoreApp } from "../src/host/core.ts";
import { publicMain } from "../src/public.ts";
import { STREAM_HEADERS_TIMEOUT_MS } from "../src/public/dispatch.ts";
import { createPublicMcpSession, parseMcpFlags, type PublicMcpOptions } from "../src/public/mcp.ts";
import { HxError } from "../src/tailnet-inventory.ts";
import { makeKit, tsStatus, type Kit } from "./helpers.ts";

const NODES = { "100.64.0.1": "lab", "100.64.0.2": "shed" } as const;
// Fleet built-ins and names that must never surface in public output (short forms of official plugins may).
const FLEET_WORDS = /\b(deploy|secret|infra|check|gpu|wake|sleep|apply|jobs|gap|backup)\b|darwin-executor/;

interface Fixture { kit: Kit; hits: { node: string; method: string; path: string; body: string }[]; dropWrites: boolean; refuse: boolean }

function greenhouse(fx: Fixture) {
  return defineModule("greenhouse", [
    { action: "reading", summary: "Read the temperature", method: "GET", path: "/temperature",
      hx: { readOnly: true, scope: "read" }, response: { type: "object", properties: { degrees: { type: "number" } } },
      handler: async () => ({ degrees: 21 }) },
    { action: "water", summary: "Water the beds", method: "POST", path: "/water",
      body: { type: "object", properties: { litres: { type: "integer", minimum: 1, maximum: 50 } }, required: ["litres"], additionalProperties: false },
      hx: { readOnly: false, scope: "actions" }, response: { type: "object" },
      handler: async ({ request }) => {
        if (fx.refuse) return Response.json({ error: "beds are full" }, { status: 409 });
        return { watered: ((await request.json()) as { litres: number }).litres };
      } },
    { action: "watch", summary: "Follow readings", method: "GET", path: "/watch", stream: true,
      hx: { readOnly: true, scope: "read" }, response: { type: "object" },
      handler: async () => new Response("data: {\"degrees\":21}\n\ndata: {\"degrees\":22}\n\n", { headers: { "content-type": "text/event-stream" } }) },
  ]);
}

let current: Fixture | undefined;
let configDir: string | undefined;
afterEach(() => {
  current?.kit.cleanup();
  if (configDir) rmSync(configDir, { recursive: true, force: true });
  current = configDir = undefined;
});

function fixture(opts: { env?: Record<string, string>; tty?: boolean; columns?: number; signal?: AbortSignal; extra?: Procedure[]; offline?: string } = {}): Fixture {
  const fx = { hits: [], dropWrites: false, refuse: false } as unknown as Fixture;
  const apps = Object.fromEntries(Object.entries(NODES).map(([ip, node]) => [ip, createCoreApp({ node, version: `v-${node}`,
    procedures: [...greenhouse(fx), ...(opts.extra ?? [])], onError: (e) => { throw e; } })]));
  fx.kit = makeKit({
    status: tsStatus([{ name: "lab", self: true, ip: "100.64.0.1" }, { name: "shed", ip: "100.64.0.2" },
      ...(opts.offline ? [{ name: opts.offline, online: false, ip: "100.64.0.3" }] : [])]),
    env: { USER: "casey", ...opts.env }, tty: opts.tty, columns: opts.columns, signal: opts.signal,
    exec: (argv) => argv[0] === "logger" ? { code: 0, stdout: "", stderr: "" } : undefined,
  });
  fx.kit.deps.hostUrl = (peer) => `http://${peer.ips[0]}:7710`;
  fx.kit.deps.fetch = async (url, init) => {
    const { hostname, pathname } = new URL(url);
    const node = NODES[hostname as keyof typeof NODES];
    const request = new Request(url, init);
    const body = request.method === "POST" ? await request.clone().text() : "";
    fx.hits.push({ node, method: request.method, path: pathname, body });
    const response = await apps[hostname]!(request);
    if (fx.dropWrites && request.method === "POST") throw new Error("connection reset");
    return response;
  };
  return current = fx;
}

const writes = (fx: Fixture) => fx.hits.filter((h) => h.method === "POST");

test("help is the public table: own commands, no fleet built-ins or names", async () => {
  const { kit } = fixture();
  expect(await publicMain([], kit.deps)).toBe(0);
  const help = kit.out();
  for (const name of ["version", "help", "completion", "auth", "nodes", "init", "ssh", "run", "cp", "sync", "mcp"]) expect(help).toContain(`  ${name} `);
  expect(help.match(FLEET_WORDS)?.[0]).toBeUndefined();
  expect(await publicMain(["help", "run"], kit.deps)).toBe(0);
  expect(kit.out()).toContain("usage: hx @<node>|@all run -- <command...>");
});

test("output is readable text by default; --json is compact when piped and indented on a terminal", async () => {
  const isJson = (text: string) => { try { JSON.parse(text); return true; } catch { return false; } };
  const commands = [["@shed", "greenhouse", "reading"], ["@all", "greenhouse", "reading"], ["@shed"], ["greenhouse"], ["nodes"], ["@all", "nodes"], ["version"], ["@shed", "version"], ["auth"], ["@shed", "auth"]];
  for (const tty of [false, true]) {
    for (const argv of commands) {
      const plain = fixture({ tty });
      expect(await publicMain(argv, plain.kit.deps)).toBe(0);
      expect(plain.kit.out().trim()).not.toBe("");
      expect(isJson(plain.kit.out()), `${argv.join(" ")} printed JSON without --json`).toBe(false);
      plain.kit.cleanup();

      const json = fixture({ tty });
      expect(await publicMain([...argv, "--json"], json.kit.deps)).toBe(0);
      expect(isJson(json.kit.out()), `${argv.join(" ")} --json`).toBe(true);
      expect(json.kit.out().trimEnd().includes("\n")).toBe(tty);
      json.kit.cleanup();
    }
  }
  const fx = fixture();
  expect(await publicMain(["@shed", "greenhouse", "reading"], fx.kit.deps)).toBe(0);
  expect(fx.kit.out()).toBe("Degrees  21\n");
});

test("--version and -V are the version command, with or without @node", async () => {
  const fx = fixture();
  for (const flag of ["--version", "-V"]) expect(await publicMain([flag], fx.kit.deps)).toBe(0);
  expect(fx.kit.out()).toBe("hx 2026.01.01-aaaaaaa (linux-x64)\nhx 2026.01.01-aaaaaaa (linux-x64)\n");
  expect(await publicMain(["@shed", "--version"], fx.kit.deps)).toBe(0);
  expect(fx.kit.out()).toContain("shed");
});

test("a mistyped built-in command names the likely one, and a real plugin typo keeps its own hint", async () => {
  const fx = fixture();
  await expect(publicMain(["nodez"], fx.kit.deps)).rejects.toThrow('"nodez" is not a built-in command; did you mean "hx nodes"?');
  await expect(publicMain(["@shed", "greenhous", "reading"], fx.kit.deps)).rejects.toThrow(/did you mean "greenhouse"\?\)$/);
  await expect(publicMain(["zzz"], fx.kit.deps)).rejects.toThrow(/^(?!.*built-in).*unknown plugin "zzz"/s);
});

test("plugin list on this device says its STATE is configuration, not a running host", async () => {
  const fx = fixture();
  expect(await publicMain(["plugin", "list"], fx.kit.deps)).toBe(0);
  expect(fx.kit.out()).toContain("It does not mean a host is running");
  expect(fx.kit.out()).toContain("disk");
});

test("@node version, auth and nodes probe without running anything on the node", async () => {
  const fx = fixture();
  expect(await publicMain(["version"], fx.kit.deps)).toBe(0);
  expect(fx.kit.out()).toBe("hx 2026.01.01-aaaaaaa (linux-x64)\n");
  expect(await publicMain(["@shed", "version", "--json"], fx.kit.deps)).toBe(0);
  expect(JSON.parse(fx.kit.out().split("\n")[1]!)).toEqual([{ node: "shed", status: "ok", version: "v-shed" }]);
  expect(fx.hits.map((h) => `${h.node} ${h.path}`)).toEqual(["shed /.well-known/hx", "shed /.well-known/hx/openapi.json"]);

  expect(await publicMain(["@shed", "auth", "--json"], fx.kit.deps)).toBe(0);
  expect(JSON.parse(fx.kit.out().split("\n").slice(2).join("\n"))).toMatchObject({ node: "lab", target: { node: "shed", ips: ["100.64.0.2", "fd7a:115c:a1e0::2"] } });
  expect(await publicMain(["@all", "nodes", "--json"], fx.kit.deps)).toBe(0);
  expect(fx.kit.spawned).toEqual([]);
  expect(fx.kit.execed.every((argv) => argv[0] === "tailscale" && argv[1] === "status")).toBe(true);
  await expect(publicMain(["@shed", "init"], fx.kit.deps)).rejects.toThrow("runs on this device only");
  await expect(publicMain(["@all", "auth"], fx.kit.deps)).rejects.toThrow("usage: hx [@<node>] auth");
});

test("plugin reads route to the node serving them, and ask for a node when several do", async () => {
  const fx = fixture();
  await expect(publicMain(["greenhouse", "reading"], fx.kit.deps)).rejects.toThrow('runs on @lab, @shed; choose @node or @all');
  expect(await publicMain(["@shed", "greenhouse", "reading"], fx.kit.deps)).toBe(0);
  expect(fx.kit.out()).toContain("21");
  expect(await publicMain(["@all", "greenhouse", "reading", "--json"], fx.kit.deps)).toBe(0);
  expect(JSON.parse(fx.kit.out().slice(fx.kit.out().indexOf("{")))).toEqual({
    lab: { ok: true, status: 200, data: { degrees: 21 } }, shed: { ok: true, status: 200, data: { degrees: 21 } } });
  await expect(publicMain(["@shed", "greenhouse", "nope"], fx.kit.deps)).rejects.toThrow('plugin "greenhouse" has no action "nope" on @shed');
  expect(await publicMain(["@shed", "greenhouse", "water", "--help"], fx.kit.deps)).toBe(0);
  expect(fx.kit.out()).toContain("changes state: asks for confirmation, or pass --yes");
});

test("writes need --yes off a terminal, are sent once, and a lost response is uncertain, not retried", async () => {
  const fx = fixture();
  await expect(publicMain(["@shed", "greenhouse", "water", "--litres", "3"], fx.kit.deps)).rejects.toThrow("pass --yes to confirm");
  await expect(publicMain(["@shed", "greenhouse", "water", "--litres", "99", "--yes"], fx.kit.deps)).rejects.toThrow("litres");
  expect(writes(fx)).toEqual([]);

  expect(await publicMain(["@shed", "greenhouse", "water", "--litres", "3", "--yes", "--json"], fx.kit.deps)).toBe(0);
  expect(JSON.parse(fx.kit.out().trim())).toEqual({ watered: 3 });
  expect(writes(fx)).toEqual([{ node: "shed", method: "POST", path: "/water", body: '{"litres":3}' }]);

  fx.dropWrites = true;
  await expect(publicMain(["@shed", "greenhouse", "water", "--litres", "4", "--yes"], fx.kit.deps))
    .rejects.toThrow("outcome uncertain (response lost: connection reset). Inspect the target before retrying; hx did not repeat the write.");
  expect(writes(fx)).toHaveLength(2);

  expect(await publicMain(["@all", "greenhouse", "water", "--litres", "5", "--yes", "--json"], fx.kit.deps)).toBe(1);
  expect(writes(fx)).toHaveLength(4);
  const keyed = JSON.parse(fx.kit.out().slice(fx.kit.out().lastIndexOf('{"lab"')));
  expect(keyed.lab).toMatchObject({ ok: false, outcome: "uncertain" });

  fx.dropWrites = false;
  fx.refuse = true;
  await expect(publicMain(["@lab", "greenhouse", "water", "--litres", "1", "--yes"], fx.kit.deps)).rejects.toThrow("beds are full (HTTP 409)");
  expect(writes(fx)).toHaveLength(5);
});

test("a terminal prompt confirms a write; declining sends nothing", async () => {
  const fx = fixture({ tty: true });
  expect(await publicMain(["@lab", "greenhouse", "water", "--litres", "2"], fx.kit.deps)).toBe(1);
  expect(fx.kit.err()).toContain("aborted");
  expect(writes(fx)).toEqual([]);
});

test("streams print each event, prefixed per node on fan-out", async () => {
  const fx = fixture();
  expect(await publicMain(["@lab", "greenhouse", "watch", "--json"], fx.kit.deps)).toBe(0);
  expect(fx.kit.out()).toBe('{"degrees":21}\n{"degrees":22}\n');
  expect(await publicMain(["@all", "greenhouse", "watch"], fx.kit.deps)).toBe(0);
  const lines = fx.kit.out().split("\n").slice(2).filter(Boolean).sort();
  expect(lines).toEqual(["[lab]  degrees=21", "[lab]  degrees=22", "[shed] degrees=21", "[shed] degrees=22"]);
  expect(fx.kit.err()).toBe("");
  expect(await publicMain(["@all", "greenhouse", "watch", "--json"], fx.kit.deps)).toBe(0);
  expect(fx.kit.out().split("\n").slice(6).filter(Boolean).map((l) => JSON.parse(l))).toContainEqual({ node: "shed", data: { degrees: 22 } });
});

// ---- output, streaming and error polish -------------------------------------------------------------

// The events first; on the next read the stream closes, fails, or waits for the request to be aborted.
const sse = (chunks: string[], end: "close" | "error" | "hang" = "close", signal?: AbortSignal) => {
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
        return;
      }
      if (end === "close") controller.close();
      if (end === "error") controller.error(new Error("socket closed"));
      if (end === "hang") return new Promise<void>((resolve) => signal?.addEventListener("abort", () => { controller.error(new Error("aborted")); resolve(); }, { once: true }));
    },
  });
};
const journalSchema = { type: "object", properties: { timestamp: { type: "string" }, unit: { type: "string" }, priority: { type: ["integer", "null"] }, message: { type: "string" } } };
const journalEvent = (message: string, priority = 4) =>
  `event: message\ndata: ${JSON.stringify({ timestamp: "2026-12-10T23:04:05Z", unit: "pump.service", priority, message })}\n\n: ping\n\n`;

function logs(end: "close" | "error" | "hang" | "event-error") {
  return defineModule("pump", [{ action: "follow", summary: "Follow the pump log", method: "GET", path: "/pump/follow", stream: true,
    hx: { readOnly: true, scope: "read" }, response: journalSchema,
    handler: async ({ request }) => new Response(sse([journalEvent("pressure low"),
      ...(end === "event-error" ? ['event: error\ndata: {"error":"Journal follow failed","hint":"see hx host log"}\n\n', journalEvent("never shown")] : [])],
    end === "event-error" ? "close" : end, request.signal), { headers: { "content-type": "text/event-stream" } }) }]);
}

test("fan-out results are @node sections with the body indented; errors are one marked line without repeating the node", async () => {
  const fx = fixture();
  expect(await publicMain(["@all", "greenhouse", "reading"], fx.kit.deps)).toBe(0);
  expect(fx.kit.out().slice(fx.kit.out().indexOf("@lab"))).toBe("@lab\n  Degrees  21\n\n@shed\n  Degrees  21\n");
  fx.refuse = true;
  const before = fx.kit.out().length;
  expect(await publicMain(["@all", "greenhouse", "water", "--litres", "1", "--yes"], fx.kit.deps)).toBe(1);
  expect(fx.kit.out().slice(before)).toBe("@lab  error: beds are full (HTTP 409)\n\n@shed  error: beds are full (HTTP 409)\n");
});

test("a stream event is formatted with the event schema: a journal line, not inline JSON", async () => {
  const fx = fixture({ extra: logs("close") });
  expect(await publicMain(["@lab", "pump", "follow"], fx.kit.deps)).toBe(0);
  expect(fx.kit.out().split("\n").at(-2)).toBe("2026-12-10 23:04:05 UTC pump.service warning pressure low");
  expect(fx.kit.err()).toBe("");
  expect(await publicMain(["@lab", "pump", "follow", "--json"], fx.kit.deps)).toBe(0);
  expect(JSON.parse(fx.kit.out().split("\n").at(-2)!)).toEqual({ timestamp: "2026-12-10T23:04:05Z", unit: "pump.service", priority: 4, message: "pressure low" });
});

test("a host-ended stream exits 0 and says so on a terminal; event: error and a dropped connection exit 1 on stderr", async () => {
  const tty = fixture({ tty: true, extra: logs("close") });
  expect(await publicMain(["@lab", "pump", "follow"], tty.kit.deps)).toBe(0);
  expect(tty.kit.err()).toBe("hx: @lab: stream ended by host\n");
  tty.kit.cleanup();

  const failed = fixture({ extra: logs("event-error") });
  expect(await publicMain(["@lab", "pump", "follow"], failed.kit.deps)).toBe(1);
  expect(failed.kit.out()).toContain("pressure low");
  expect(failed.kit.out()).not.toContain("never shown");
  expect(failed.kit.out()).not.toContain("Journal follow failed");
  expect(failed.kit.err()).toBe("hx: @lab: Journal follow failed\nhint: see hx host log\n");
  failed.kit.cleanup();

  const dropped = fixture({ tty: true, extra: logs("error") });
  expect(await publicMain(["@lab", "pump", "follow"], dropped.kit.deps)).toBe(1);
  expect(dropped.kit.out()).toContain("pressure low");
  expect(dropped.kit.err()).toBe("hx: @lab: stream interrupted: socket closed\n");
});

test("Ctrl-C stops a stream cleanly with exit 130 and no error", async () => {
  const stop = new AbortController();
  const fx = fixture({ signal: stop.signal, extra: logs("hang") });
  const out = fx.kit.deps.out;
  fx.kit.deps.out = (s) => { out(s); if (s.includes("pressure low")) stop.abort(); };
  expect(await publicMain(["@lab", "pump", "follow"], fx.kit.deps)).toBe(130);
  expect(fx.kit.err()).toBe("");
});

test("a stream must send its headers in time, but the stream itself is not capped", async () => {
  let deadline = new AbortController();
  const timedOut = () => deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));
  let printed: () => void = () => {};
  const fx = fixture({ extra: [...logs("close"), ...defineModule("slow", [{ action: "follow", summary: "s", method: "GET", path: "/slow", stream: true,
    hx: { readOnly: true, scope: "read" }, response: journalSchema,
    // One event; the deadline passes once it is printed; then a second event, unless the request was aborted.
    handler: async ({ request }) => {
      const first = new Promise<void>((resolve) => { printed = resolve; });
      let pulls = 0;
      return new Response(new ReadableStream<Uint8Array>({ async pull(controller) {
        if (pulls++ === 0) return controller.enqueue(new TextEncoder().encode(journalEvent("first")));
        await first;
        if (request.signal.aborted) return controller.error(new Error("aborted")); // as a real fetch body would
        controller.enqueue(new TextEncoder().encode(journalEvent("still flowing")));
        controller.close();
      } }));
    } }])] });
  const asked: number[] = [];
  fx.kit.deps.timeoutSignal = (ms) => { asked.push(ms); return ms === STREAM_HEADERS_TIMEOUT_MS ? deadline.signal : AbortSignal.timeout(ms); };
  const real = fx.kit.deps.fetch;
  // A host that accepts the connection and never answers.
  fx.kit.deps.fetch = (url, init) => new URL(url).pathname !== "/pump/follow" ? real(url, init) : new Promise((_, reject) => {
    init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
    timedOut();
  });
  expect(await publicMain(["@lab", "pump", "follow"], fx.kit.deps)).toBe(1);
  expect(fx.kit.err()).toBe("hx: no response from the hx host on @lab within 30 s; is hx host running there? Check: hx @lab nodes\n");
  expect(asked).toContain(STREAM_HEADERS_TIMEOUT_MS);

  deadline = new AbortController();
  const out = fx.kit.deps.out;
  fx.kit.deps.out = (s) => { out(s); if (s.includes("first")) { timedOut(); printed(); } };
  expect(await publicMain(["@lab", "slow", "follow"], fx.kit.deps)).toBe(0);
  expect(deadline.signal.aborted).toBe(true);
  expect(fx.kit.out()).toContain("still flowing");
  expect(fx.kit.err()).toEndWith("nodes\n");
});

test("host errors show the error, the HTTP status and the host's hint", async () => {
  const fx = fixture({ extra: defineModule("bed", [{ action: "show", summary: "s", method: "GET", path: "/bed", hx: { readOnly: true, scope: "read" }, response: {},
    handler: async () => { throw new ProcedureError(404, "No such bed", { hint: "list beds with: hx bed list" }); } }]) });
  await expect(publicMain(["@shed", "bed", "show"], fx.kit.deps)).rejects.toThrow("@shed: bed show: No such bed (HTTP 404)\nhint: list beds with: hx bed list");
  // A disabled route's hint from an older client's point of view: the host's 404 hint reaches the caller.
  const real = fx.kit.deps.fetch;
  fx.kit.deps.fetch = async (url, init) => new URL(url).pathname === "/temperature"
    ? Response.json({ error: "Not Found", hint: 'add "greenhouse" to "plugins"' }, { status: 404 }) : real(url, init);
  await expect(publicMain(["@shed", "greenhouse", "reading"], fx.kit.deps)).rejects.toThrow('Not Found (HTTP 404)\nhint: add "greenhouse" to "plugins"');
});

test("transport failures name the node and say what to check; writes keep the uncertain outcome", async () => {
  const fx = fixture();
  const real = fx.kit.deps.fetch;
  let failure: Error = Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), { code: "ConnectionRefused" });
  fx.kit.deps.fetch = async (url, init) => ["/temperature", "/water"].includes(new URL(url).pathname) ? Promise.reject(failure) : real(url, init);
  await expect(publicMain(["@shed", "greenhouse", "reading"], fx.kit.deps))
    .rejects.toThrow("cannot connect to the hx host on @shed (connection refused); is hx host running there? Check: hx @shed nodes");
  failure = new DOMException("The operation timed out.", "TimeoutError");
  await expect(publicMain(["@shed", "greenhouse", "reading"], fx.kit.deps)).rejects.toThrow("no response from the hx host on @shed within 240 s");
  failure = Object.assign(new Error("getaddrinfo ENOTFOUND shed"), { code: "ENOTFOUND" });
  await expect(publicMain(["@shed", "greenhouse", "reading"], fx.kit.deps)).rejects.toThrow("cannot resolve the address of @shed");
  failure = new Error("connection reset");
  await expect(publicMain(["@shed", "greenhouse", "water", "--litres", "4", "--yes"], fx.kit.deps))
    .rejects.toThrow("@shed: greenhouse water: outcome uncertain (response lost: connection reset). Inspect the target before retrying; hx did not repeat the write.");
});

test("typos get a did-you-mean; flag errors keep the --help hint", async () => {
  const fx = fixture();
  await expect(publicMain(["@shed", "greenhous", "reading"], fx.kit.deps)).rejects.toThrow('unknown plugin "greenhous" on @shed (did you mean "greenhouse"?)');
  await expect(publicMain(["@shed", "greenhouse", "redaing"], fx.kit.deps)).rejects.toThrow('has no action "redaing" on @shed (did you mean "greenhouse reading"?)');
  await expect(publicMain(["@shed", "zzz", "reading"], fx.kit.deps)).rejects.toThrow(/unknown plugin "zzz" on @shed$/);
  await expect(publicMain(["@shed", "greenhouse", "water", "--litre", "3", "--yes"], fx.kit.deps))
    .rejects.toThrow(/^unknown flag --litre \(did you mean --litres\?\)\n(.*\n)*Try: hx greenhouse water --help$/);
});

test("the command list fits the terminal: summaries are cut with an ellipsis, never wrapped; piped output is whole", async () => {
  const long = "Read the temperature of every bed in the greenhouse and report the average";
  const extra = defineModule("verbose", [{ action: "read", summary: long, method: "GET", path: "/verbose", hx: { readOnly: true, scope: "read" }, response: {}, handler: async () => ({}) }]);
  const tty = fixture({ tty: true, columns: 60, extra, env: { NO_COLOR: "1" } });
  expect(await publicMain(["@shed"], tty.kit.deps)).toBe(0);
  const lines = tty.kit.out().trimEnd().split("\n");
  for (const line of lines) expect(line.length).toBeLessThanOrEqual(60);
  expect(lines.find((l) => l.startsWith("verbose"))).toEndWith("…");
  tty.kit.cleanup();
  const piped = fixture({ extra });
  expect(await publicMain(["@shed"], piped.kit.deps)).toBe(0);
  expect(piped.kit.out()).toContain(long);
});

test("run, ssh and cp log in from the config file, else as the current user, never root", async () => {
  configDir = mkdtempSync(join(tmpdir(), "hx-config-"));
  const config = join(configDir, "config.json");
  const fx = fixture({ env: { HX_CONFIG: config } });

  expect(await publicMain(["@shed", "run", "--", "uptime"], fx.kit.deps)).toBe(0);
  expect(fx.kit.spawned.at(-1)).toContain("casey@100.64.0.2");

  writeFileSync(config, JSON.stringify({ login: "ops", logins: { shed: "pat" } }));
  expect(await publicMain(["@all", "run", "--", "uptime"], fx.kit.deps)).toBe(0);
  expect(fx.kit.spawned.at(-1)).toContain("pat@100.64.0.2");
  expect(fx.kit.spawned.at(-2)).toEqual(["sh", "-c", "uptime"]);

  expect(await publicMain(["ssh", "shed"], fx.kit.deps)).toBe(0);
  expect(fx.kit.spawned.at(-1)).toEqual(expect.arrayContaining(["ssh", "HostName=100.64.0.2", "pat@shed.tail1234.ts.net"]));
  expect(await publicMain(["@shed", "ssh", "--root"], fx.kit.deps)).toBe(0);
  expect(fx.kit.spawned.at(-1)).toContain("root@shed.tail1234.ts.net");
  expect(fx.kit.spawned.flat().filter((arg) => arg === "root@shed.tail1234.ts.net")).toHaveLength(1);

  // The fake exec has no ssh, so the first path probe fails; it must already use the configured login.
  writeFileSync(config, JSON.stringify({ logins: { lab: "a", shed: "b" } }));
  await expect(publicMain(["cp", "/tmp/x", "@shed:/y"], fx.kit.deps)).rejects.toThrow("path check failed");
  expect(fx.kit.execed.flat()).toContain("b@100.64.0.2");
  await expect(publicMain(["sync", "/tmp/x", "@shed:/y", "--as", "kim"], fx.kit.deps)).rejects.toThrow("path check failed");
  expect(fx.kit.execed.flat()).toContain("kim@100.64.0.2");
  expect(fx.kit.execed.flat()).not.toContain("root@100.64.0.2");
  writeFileSync(config, JSON.stringify({ login: "root;rm" }));
  await expect(publicMain(["@shed", "run", "--", "true"], fx.kit.deps)).rejects.toThrow("login must be a user name");
  writeFileSync(config, JSON.stringify({ user: "x" }));
  await expect(publicMain(["@shed", "run", "--", "true"], fx.kit.deps)).rejects.toThrow("unknown key user");
});

test("completion uses the public table and cached peers", async () => {
  const fx = fixture();
  await publicMain(["nodes"], fx.kit.deps);
  const words = async (...line: string[]) => {
    const out: string[] = [];
    expect(await publicMain(["__complete", "bash", String(line.length), "--", "hx", ...line.slice(0, -1), line.at(-1)!], { ...fx.kit.deps, out: (s) => out.push(s) })).toBe(0);
    return out.join("").split("\n").filter(Boolean);
  };
  const top = await words("");
  expect(top).toEqual(expect.arrayContaining(["help", "run", "mcp", "greenhouse"]));
  expect(top.join(" ").match(FLEET_WORDS)?.[0]).toBeUndefined();
  expect(await words("@sh")).toEqual(["@shed"]);
  expect(await words("@shed", "")).toEqual(expect.arrayContaining(["version", "auth", "nodes", "ssh", "run", "greenhouse"]));
  expect(await words("@shed", "")).not.toContain("init");
  expect(await words("completion", "z")).toEqual(["zsh"]);
  expect(await publicMain(["completion", "fish"], fx.kit.deps)).toBe(0);
  expect(fx.kit.out()).toContain("complete -c hx");
});

test("MCP lists nodes, disk and plugin tools; run only behind --allow-run; writes need confirm", async () => {
  const fx = fixture();
  const session = (allowRun: boolean) => {
    type Reply = { result: { tools: { name: string }[]; isError?: boolean; content: { text: string }[]; structuredContent?: unknown } };
    const replies: Reply[] = [];
    const s = createPublicMcpSession(fx.kit.deps, (r) => { replies.push(r as Reply); }, { allowRun, login: () => "casey" });
    return { replies, call: (msg: object) => s.receive(JSON.stringify({ jsonrpc: "2.0", ...msg })) };
  };
  const start = async (allowRun: boolean) => {
    const s = session(allowRun);
    await s.call({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
    await s.call({ method: "notifications/initialized" });
    await s.call({ id: 2, method: "tools/list" });
    return s;
  };
  const plain = await start(false);
  const names = plain.replies[1]!.result.tools.map((t: { name: string }) => t.name);
  expect(names).toEqual(["nodes", "disk", "greenhouse_reading", "greenhouse_water"]);

  await plain.call({ id: 3, method: "tools/call", params: { name: "greenhouse_water", arguments: { node: "shed", litres: 2 } } });
  expect(plain.replies[2]!.result).toMatchObject({ isError: true });
  await plain.call({ id: 4, method: "tools/call", params: { name: "run", arguments: { node: "shed", command: ["id"], confirm: true } } });
  expect(plain.replies[3]!.result.content[0]!.text).toContain("--allow-run");
  expect(writes(fx)).toEqual([]);
  expect(fx.kit.execed.some((argv) => argv[0] === "ssh")).toBe(false);

  await plain.call({ id: 5, method: "tools/call", params: { name: "greenhouse_water", arguments: { node: "shed", litres: 2, confirm: true } } });
  expect(plain.replies[4]!.result.structuredContent).toEqual({ watered: 2 });
  await plain.call({ id: 6, method: "tools/call", params: { name: "disk", arguments: { node: "shed" } } });
  expect(plain.replies[5]!.result.content[0]!.text).toContain("does not serve the disk plugin");

  const open = await start(true);
  expect(open.replies[1]!.result.tools.map((t: { name: string }) => t.name)).toContain("run");
  await open.call({ id: 3, method: "tools/call", params: { name: "run", arguments: { node: "shed", command: ["id"], confirm: true } } });
  expect(fx.kit.execed.at(-1)).toContain("casey@100.64.0.2");
});

type McpReply = { id: number; result: { tools: { name: string; annotations?: Record<string, boolean> }[]; isError?: boolean; content: { text: string }[]; structuredContent?: unknown; instructions?: string } };
async function mcpSession(fx: Fixture, opts: Partial<PublicMcpOptions> = {}) {
  const replies: McpReply[] = [];
  const s = createPublicMcpSession(fx.kit.deps, (r) => { replies.push(r as McpReply); }, { allowRun: false, login: () => "casey", ...opts });
  let id = 0;
  const request = async (method: string, params?: object) => {
    await s.receive(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, ...(params ? { params } : {}) }));
    return replies.find((r) => r.id === id)!.result;
  };
  const init = await request("initialize", { protocolVersion: "2025-11-25" });
  await s.receive(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
  return {
    init,
    names: async () => (await request("tools/list")).tools.map((t) => t.name),
    tools: async () => (await request("tools/list")).tools,
    call: (name: string, args: object) => request("tools/call", { name, arguments: args }),
  };
}

test("MCP without filters is unchanged: no instructions, every tool", async () => {
  const fx = fixture();
  const mcp = await mcpSession(fx);
  expect(mcp.init).not.toHaveProperty("instructions");
  expect(await mcp.names()).toEqual(["nodes", "disk", "greenhouse_reading", "greenhouse_water"]);
  expect(fx.kit.err()).toBe("");
});

test("MCP lists all four annotation hints on every tool: reads are read-only, writes (and run) destructive", async () => {
  const vault = defineModule("vault", [{ action: "peek", summary: "Peek at the vault", method: "POST", path: "/peek",
    hx: { readOnly: true, scope: "read", confirm: true }, response: { type: "object" }, handler: async () => ({ open: false }) }]);
  const fx = fixture({ extra: vault });
  const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
  const write = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
  const hints = async (opts: Partial<PublicMcpOptions>) => {
    const mcp = await mcpSession(fx, opts);
    return Object.fromEntries((await mcp.tools()).map((t) => [t.name, t.annotations]));
  };
  // vault_peek is read-only but asks for confirm, so --read-only treats it as a write: its hints and its confirm argument agree.
  expect(await hints({ allowRun: true })).toEqual({ nodes: read, disk: read, run: write, greenhouse_reading: read, greenhouse_water: write, vault_peek: write });
  expect(await hints({ readOnly: true })).toEqual({ nodes: read, disk: read, greenhouse_reading: read });
  const mcp = await mcpSession(fx);
  expect((await mcp.call("vault_peek", { node: "shed" })).content[0]!.text).toBe("confirm=true is required; nothing was sent");
  expect((await mcp.call("vault_peek", { node: "shed", confirm: true })).structuredContent).toEqual({ open: false });
});

test("MCP --read-only lists no write tool and refuses one called by name before sending", async () => {
  const fx = fixture();
  const mcp = await mcpSession(fx, { readOnly: true });
  expect(mcp.init.instructions).toBe("hx mcp filters: read-only (write tools and run are not served).");
  expect(await mcp.names()).toEqual(["nodes", "disk", "greenhouse_reading"]);
  const refused = await mcp.call("greenhouse_water", { node: "shed", litres: 2, confirm: true });
  expect(refused).toMatchObject({ isError: true, content: [{ text: "hx mcp is read-only; nothing was sent" }] });
  expect(writes(fx)).toEqual([]);
  expect((await mcp.call("greenhouse_reading", { node: "shed" })).structuredContent).toEqual({ degrees: 21 });

  // Even a session constructed with both flags never serves or runs run.
  const both = await mcpSession(fx, { readOnly: true, allowRun: true });
  expect(await both.names()).not.toContain("run");
  expect((await both.call("run", { node: "shed", command: ["id"], confirm: true })).content[0]!.text).toBe("hx mcp is read-only; nothing was sent");
  expect(fx.kit.execed.some((argv) => argv[0] === "ssh")).toBe(false);
});

test("MCP --plugin and --exclude-plugin filter plugin tools and the disk builtin on list and call", async () => {
  const fx = fixture();
  const only = await mcpSession(fx, { plugins: ["disk"] });
  expect(only.init.instructions).toBe("hx mcp filters: plugins limited to disk.");
  expect(await only.names()).toEqual(["nodes", "disk"]);
  expect(await only.call("greenhouse_reading", { node: "shed" })).toMatchObject({ isError: true, content: [{ text: "unknown tool greenhouse_reading" }] });
  expect(fx.hits.filter((h) => h.path === "/temperature")).toEqual([]);

  const greenhouse = await mcpSession(fx, { plugins: ["greenhouse"], readOnly: true });
  expect(greenhouse.init.instructions).toBe("hx mcp filters: read-only (write tools and run are not served); plugins limited to greenhouse.");
  expect(await greenhouse.names()).toEqual(["nodes", "greenhouse_reading"]);
  expect((await greenhouse.call("disk", { node: "shed" })).content[0]!.text).toBe("unknown tool disk");

  const without = await mcpSession(fx, { excludePlugins: ["greenhouse"] });
  expect(await without.names()).toEqual(["nodes", "disk"]);
  expect((await without.call("greenhouse_water", { node: "shed", litres: 2, confirm: true })).content[0]!.text).toBe("unknown tool greenhouse_water");
  expect(writes(fx)).toEqual([]);
  expect(fx.kit.err()).toBe("");

  // Names that are neither official plugins nor served anywhere get one stderr warning per session; official ones do not.
  const typo = await mcpSession(fx, { plugins: ["greenhose", "gpu"] });
  expect(await typo.names()).toEqual(["nodes"]);
  await typo.names();
  expect(fx.kit.err()).toBe("hx: warning: no node serves greenhose and it is not an official plugin\n");
});

test("MCP probes only the node a call names", async () => {
  const fx = fixture();
  const mcp = await mcpSession(fx);
  expect((await mcp.call("greenhouse_reading", { node: "shed" })).structuredContent).toEqual({ degrees: 21 });
  expect([...new Set(fx.hits.map((h) => h.node))]).toEqual(["shed"]);
});

test('MCP node "all" reads every node, reports the failed and unreachable ones, and never writes', async () => {
  const fx = fixture({ offline: "attic" });
  const send = fx.kit.deps.fetch;
  const down = new Set(["lab"]);
  fx.kit.deps.fetch = async (url, init) => {
    const { hostname, pathname } = new URL(url);
    if (pathname === "/temperature" && down.has(NODES[hostname as keyof typeof NODES])) throw new Error("connection reset");
    return send(url, init);
  };
  const mcp = await mcpSession(fx);
  const partial = await mcp.call("greenhouse_reading", { node: "all" });
  expect(partial.isError).toBeUndefined();
  expect(partial.structuredContent).toMatchObject({
    shed: { ok: true, status: 200, data: { degrees: 21 } },
    lab: { ok: false, status: 0, error: expect.stringContaining("@lab dropped") },
    attic: { ok: false, status: 0, error: "offline", skipped: true },
  });
  down.add("shed");
  expect((await mcp.call("greenhouse_reading", { node: "all" })).isError).toBe(true);

  const water = await mcp.call("greenhouse_water", { node: "all", litres: 2, confirm: true });
  expect(water).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("node must be one of") }] });
  expect(writes(fx)).toEqual([]);
});

test('MCP disk takes node "all", and probes one node when one is named', async () => {
  const disk = defineModule("disk", [{ action: "usage", summary: "Disk usage", method: "GET", path: "/disk",
    hx: { readOnly: true, scope: "read" }, response: { type: "object" }, handler: async () => ({ used: 1 }) }]);
  const fx = fixture({ extra: disk });
  const mcp = await mcpSession(fx);
  expect((await mcp.call("disk", { node: "shed" })).structuredContent).toEqual({ used: 1 });
  expect([...new Set(fx.hits.map((h) => h.node))]).toEqual(["shed"]);
  expect((await mcp.call("disk", { node: "all" })).structuredContent)
    .toEqual({ lab: { ok: true, status: 200, data: { used: 1 } }, shed: { ok: true, status: 200, data: { used: 1 } } });
});

test("MCP cuts a large result to max_bytes as valid JSON, sharing it between nodes", async () => {
  const rows = defineModule("ledger", [{ action: "rows", summary: "Many rows", method: "GET", path: "/rows",
    hx: { readOnly: true, scope: "read" }, response: { type: "object" },
    handler: async () => ({ total: 500, rows: Array.from({ length: 500 }, (_, id) => ({ id, note: "é".repeat(20) })) }) }]);
  const fx = fixture({ extra: rows });
  const mcp = await mcpSession(fx);
  const cut = await mcp.call("ledger_rows", { node: "all", max_bytes: 4096 });
  const text = cut.content[0]!.text;
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4096);
  const value = JSON.parse(text) as { truncated: boolean; cuts: { path: string; of: number }[]; data: Record<string, { ok: boolean; data: { total: number; rows: { id: number }[] } }> };
  expect(value).toEqual(cut.structuredContent as typeof value);
  expect(value.truncated).toBe(true);
  expect(value.cuts).toContainEqual(expect.objectContaining({ path: "$.shed.data.rows", of: 500 }));
  for (const node of ["lab", "shed"]) {
    expect(value.data[node]).toMatchObject({ ok: true, data: { total: 500 } });
    expect(value.data[node]!.data.rows.length).toBeGreaterThan(5);
  }

  const whole = await mcp.call("ledger_rows", { node: "shed" });
  expect((whole.structuredContent as { rows: unknown[] }).rows).toHaveLength(500);
  const before = fx.hits.length;
  expect(await mcp.call("greenhouse_water", { node: "shed", litres: 2, confirm: true, max_bytes: 10 })).toMatchObject({ isError: true });
  expect(fx.hits.length).toBe(before);
});

test("hx mcp flag parsing: filters, the --allow-run conflict and usage errors", async () => {
  expect(parseMcpFlags([])).toEqual({ allowRun: false, allowSecretWrites: false, readOnly: false, excludePlugins: [] });
  expect(parseMcpFlags(["--read-only", "--plugin", "disk,health", "--plugin=greenhouse", "--exclude-plugin", "gpu"]))
    .toEqual({ allowRun: false, allowSecretWrites: false, readOnly: true, plugins: ["disk", "health", "greenhouse"], excludePlugins: ["gpu"] });
  expect(parseMcpFlags(["--allow-run"])).toMatchObject({ allowRun: true, readOnly: false });
  expect(parseMcpFlags(["--allow-secrets-writes", "--plugin", "secrets"])).toMatchObject({ allowSecretWrites: true, plugins: ["secrets"] });
  const bad: [string[], string][] = [
    [["--read-only", "--allow-run"], "--read-only and --allow-run cannot be combined"],
    [["--plugin"], "--plugin needs a plugin name"],
    [["--plugin="], "--plugin needs a plugin name"],
    [["--plugin", "disk,"], 'invalid plugin name ""'],
    [["--plugin", "Disk"], 'invalid plugin name "Disk"'],
    [["--exclude-plugin", "a-b"], 'invalid plugin name "a-b"'],
    [["--plugin", "disk", "--plugin", "disk"], "--plugin disk given twice"],
    [["--read-only", "--read-only"], "--read-only given twice"],
    [["--read-only", "--allow-secrets-writes"], "--read-only and --allow-secrets-writes cannot be combined"],
    [["--allow-secrets-writes", "--allow-secrets-writes"], "--allow-secrets-writes given twice"],
    [["--plugin", "disk", "--exclude-plugin", "disk"], "disk is both included and excluded"],
    [["--plugins", "disk"], 'unknown argument "--plugins"'],
    [["stdio"], 'unknown argument "stdio"'],
  ];
  for (const [args, message] of bad) {
    let thrown: unknown;
    try { parseMcpFlags(args); } catch (e) { thrown = e; }
    expect(thrown).toBeInstanceOf(HxError);
    expect((thrown as HxError).message).toContain(message);
    expect((thrown as HxError).code).toBe(2);
  }

  const fx = fixture();
  await expect(publicMain(["mcp", "--read-only", "--allow-run"], fx.kit.deps)).rejects.toMatchObject({ code: 2, message: expect.stringContaining("cannot be combined") });
  await expect(publicMain(["mcp", "--json"], fx.kit.deps)).rejects.toMatchObject({ code: 2 });
  await expect(publicMain(["mcp", "--yes"], fx.kit.deps)).rejects.toMatchObject({ code: 2 });
  expect(await publicMain(["mcp", "--help"], fx.kit.deps)).toBe(0);
  expect(fx.kit.out()).toContain("--exclude-plugin");
  expect(fx.kit.out()).toContain("nodes is always served");
});

test("completion offers hx mcp flags and plugin names after --plugin", async () => {
  const fx = fixture();
  await publicMain(["nodes"], fx.kit.deps);
  const words = async (...line: string[]) => {
    const out: string[] = [];
    expect(await publicMain(["__complete", "bash", String(line.length), "--", "hx", ...line], { ...fx.kit.deps, out: (s) => out.push(s) })).toBe(0);
    return out.join("").split("\n").filter(Boolean);
  };
  expect(await words("mcp", "--")).toEqual(["--allow-run", "--allow-secrets-writes", "--read-only", "--plugin", "--exclude-plugin"]);
  expect(await words("mcp", "--read-only", "--")).toEqual(["--plugin", "--exclude-plugin"]);
  expect(await words("mcp", "--allow-run", "--")).toEqual(["--allow-secrets-writes", "--plugin", "--exclude-plugin"]);
  expect(await words("mcp", "--plugin", "gr")).toEqual(["greenhouse"]);
  expect(await words("mcp", "--exclude-plugin", "disk,gre")).toEqual(["disk,greenhouse"]);
});

test("init is the Tailscale core: no hx install, host service, completion or personal environment", async () => {
  const fx = fixture();
  expect(await publicMain(["init", "--name", "garden", "--dry-run"], fx.kit.deps)).toBe(0);
  const plan = fx.kit.out();
  expect(plan).toContain("Install Tailscale");
  expect(plan).toContain("Sign in to Tailscale");
  for (const absent of ["Install hx", "hx host", "completion", "environment", "per-user"]) expect(plan).not.toContain(absent);
  // The personal environment is opt-in: only --environment or --dotfiles add it, as the last step.
  expect(await publicMain(["init", "--name", "garden", "--dotfiles", "octo/dots", "--dry-run"], fx.kit.deps)).toBe(0);
  expect(fx.kit.out()).toMatch(/\d+\. Set up my environment: clone octo\/dots with chezmoi, install its declared packages and apply\n$/);
  await expect(publicMain(["init", "--dotfiles"], fx.kit.deps)).rejects.toThrow("usage: hx init");
  expect(fx.kit.spawned).toEqual([]);
});
