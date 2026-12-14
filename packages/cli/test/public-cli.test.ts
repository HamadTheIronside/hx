// Public client command table against an in-process two-node fixture (lab, shed) serving one SDK module.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { defineModule } from "@hx-exec/sdk";
import { createCoreApp } from "../src/host/core.ts";
import { publicMain } from "../src/public.ts";
import { createPublicMcpSession } from "../src/public/mcp.ts";
import { makeKit, tsStatus, type Kit } from "./helpers.ts";

const NODES = { "100.64.0.1": "lab", "100.64.0.2": "shed" } as const;
// Fleet built-ins and names that must never surface in public output.
const FLEET_WORDS = /\b(deploy|secret|infra|check|me|gpu|health|wake|sleep|specs|apply|logs|svc|jobs|gap|backup|update|audit)\b|--environment|darwin-executor/;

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

function fixture(opts: { env?: Record<string, string>; tty?: boolean } = {}): Fixture {
  const fx = { hits: [], dropWrites: false, refuse: false } as unknown as Fixture;
  const apps = Object.fromEntries(Object.entries(NODES).map(([ip, node]) => [ip, createCoreApp({ node, version: `v-${node}`, procedures: greenhouse(fx), onError: (e) => { throw e; } })]));
  fx.kit = makeKit({
    status: tsStatus([{ name: "lab", self: true, ip: "100.64.0.1" }, { name: "shed", ip: "100.64.0.2" }]),
    env: { USER: "casey", ...opts.env }, tty: opts.tty,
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

test("module reads route to the node serving them, and ask for a node when several do", async () => {
  const fx = fixture();
  await expect(publicMain(["greenhouse", "reading"], fx.kit.deps)).rejects.toThrow('runs on @lab, @shed; choose @node or @all');
  expect(await publicMain(["@shed", "greenhouse", "reading"], fx.kit.deps)).toBe(0);
  expect(fx.kit.out()).toContain("21");
  expect(await publicMain(["@all", "greenhouse", "reading", "--json"], fx.kit.deps)).toBe(0);
  expect(JSON.parse(fx.kit.out().slice(fx.kit.out().indexOf("{")))).toEqual({
    lab: { ok: true, status: 200, data: { degrees: 21 } }, shed: { ok: true, status: 200, data: { degrees: 21 } } });
  await expect(publicMain(["@shed", "greenhouse", "nope"], fx.kit.deps)).rejects.toThrow('module "greenhouse" has no action "nope" on @shed');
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
  expect(lines).toHaveLength(4);
  expect(lines[0]).toStartWith("[lab] ");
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
  expect(fx.kit.spawned.at(-1)).toEqual(expect.arrayContaining(["ssh", "pat@100.64.0.2"]));
  expect(await publicMain(["@shed", "ssh", "--root"], fx.kit.deps)).toBe(0);
  expect(fx.kit.spawned.at(-1)).toContain("root@100.64.0.2");
  expect(fx.kit.spawned.flat().filter((arg) => arg === "root@100.64.0.2")).toHaveLength(1);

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

test("MCP lists nodes, disk and module tools; run only behind --allow-run; writes need confirm", async () => {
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
  expect(plain.replies[5]!.result.content[0]!.text).toContain("does not serve the disk module");

  const open = await start(true);
  expect(open.replies[1]!.result.tools.map((t: { name: string }) => t.name)).toContain("run");
  await open.call({ id: 3, method: "tools/call", params: { name: "run", arguments: { node: "shed", command: ["id"], confirm: true } } });
  expect(fx.kit.execed.at(-1)).toContain("casey@100.64.0.2");
});

test("init is the Tailscale core: no hx install, host service, completion or personal environment", async () => {
  const fx = fixture();
  expect(await publicMain(["init", "--name", "garden", "--dry-run"], fx.kit.deps)).toBe(0);
  const plan = fx.kit.out();
  expect(plan).toContain("Install Tailscale");
  expect(plan).toContain("Sign in to Tailscale");
  for (const absent of ["Install hx", "hx host", "completion", "environment", "per-user"]) expect(plan).not.toContain(absent);
  await expect(publicMain(["init", "--environment"], fx.kit.deps)).rejects.toThrow("usage: hx init");
  expect(fx.kit.spawned).toEqual([]);
});
