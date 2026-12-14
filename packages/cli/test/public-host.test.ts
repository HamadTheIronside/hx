import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { discover } from "../src/discovery.ts";
import { createCoreApp, type HostFetch, type HostIO } from "../src/host/core.ts";
import { checkProcedures } from "../src/host/define.ts";
import { catalogStatus, disabledRoutes, officialPlugins, pluginVersion, readOnlyPreset, type CatalogEntry } from "../src/host/plugins.ts";
import { pluginCommand, riskOf } from "../src/plugin-list.ts";
import { OFFICIAL_PLUGINS } from "../src/plugin-names.ts";
import { diskModule } from "../modules/disk/index.ts";
import { addressed, hostClient as client, makeKit } from "./helpers.ts";
import { publicHostCommand } from "../src/host/public-host.ts";
import { loadHostConfig } from "../src/host/config.ts";
import type { Deps } from "../src/types.ts";

const owner = "owner@example.test";

function bundle(dir: string) {
  const file = join(dir, "hx-public.js");
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/public-build.ts"), "--bundle", "--outfile", file]);
  if (!result.success) throw new Error(result.stderr.toString());
  return file;
}

/** A light host on a fake tailnet: `caller` is whoever whois says the peer is. */
function fakeTailnet() {
  const listening = Promise.withResolvers<HostFetch>();
  const state = { caller: owner, whois: 0 };
  const log: string[] = [];
  const io: HostIO = {
    now: () => 1, log: line => log.push(line),
    localapi: {
      status: async () => ({ BackendState: "Running", Self: { HostName: "lab", DNSName: "lab.tail1234.ts.net.", UserID: 1, TailscaleIPs: ["100.64.0.1"] }, User: { 1: { LoginName: owner } } }),
      whois: async () => (state.whois++, { status: 200, body: { UserProfile: { LoginName: state.caller } } }),
    },
    serve({ port, fetch }) { listening.resolve(fetch); return { port, stop: () => {} }; },
    sleep: (_, signal) => new Promise(done => signal.aborted ? done() : signal.addEventListener("abort", () => done(), { once: true })),
  };
  return { io, state, log, handler: listening.promise };
}

const weather = `
  import { defineModule } from "@hx-exec/sdk";
  export const procedures = defineModule("weather", [{
    action: "reading", summary: "Temperature", method: "GET", path: "/temperature",
    hx: { readOnly: true, scope: "read" }, response: { type: "object" },
    handler: async () => ({ degrees: 21 }),
  }]);
`;

// A local module that reports failures to the caller with the SDK's error type.
const sensor = `
  import { defineModule, fail, ProcedureError } from "@hx-exec/sdk";
  export const procedures = defineModule("sensor", [
    { action: "read", summary: "Read", method: "GET", path: "/sensor", hx: { readOnly: true, scope: "read" }, response: { type: "object" },
      handler: async () => fail(503, "Sensor offline", "check the USB cable") },
    { action: "reset", summary: "Reset", method: "POST", path: "/sensor/reset", hx: { readOnly: false, scope: "actions" }, response: { type: "object" },
      handler: async () => { throw new ProcedureError(409, "Already resetting"); } },
  ]);
`;

test("public host bundle: plugins by name, config modules, whois gate, public client", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hx-public-host-"));
  const base = makeKit();
  const stops: AbortController[] = [];
  try {
    const file = bundle(dir);
    const { publicMain, publicHostCommand } = await import(file) as typeof import("../src/public.ts");
    writeFileSync(join(dir, "weather.ts"), weather);
    // A module written before the rename still loads through the old specifier.
    writeFileSync(join(dir, "legacy.ts"), weather.replace("@hx-exec/sdk", "@hx-exec/sdk").replaceAll("weather", "legacy").replace("/temperature", "/legacy"));
    writeFileSync(join(dir, "legacy.json"), JSON.stringify({ modules: ["./legacy.ts"] }));
    const config = (name: string, body: object) => { writeFileSync(join(dir, name), JSON.stringify(body)); return join(dir, name); };
    const start = (path: string) => {
      const stop = new AbortController();
      stops.push(stop);
      const net = fakeTailnet();
      const out: string[] = [];
      const deps: Deps = { ...base.deps, platform: "linux", version: "public-test", env: {}, signal: stop.signal, out: s => out.push(s) };
      const done = publicHostCommand(deps, { config: path, check: false }, net.io);
      return { ...net, done, stop: () => stop.abort() };
    };

    // --check-config and its errors, through the bundle's own entry point.
    const outputs: string[] = [];
    const deps = { ...base.deps, platform: "linux" as const, out: (s: string) => outputs.push(s) };
    expect(await publicMain(["host", "--config", config("both.json", { plugins: ["disk"], modules: ["./weather.ts"] }), "--check-config"], deps)).toBe(0);
    expect(outputs.join("")).toBe("Host config OK (plugins: disk; 1 local procedures)\n");
    await expect(publicMain(["host", "--config", config("typo.json", { plugins: ["dsk"] }), "--check-config"], deps))
      .rejects.toThrow(`unknown plugin "dsk"; official plugins: ${[...OFFICIAL_PLUGINS].sort().join(", ")}`);
    outputs.length = 0;
    expect(await publicMain(["host", "--config", join(dir, "legacy.json"), "--check-config"], deps)).toBe(0);
    expect(outputs.join("")).toBe("Host config OK (plugins: none; 1 local procedures)\n");
    // No config: the read-only preset.
    outputs.length = 0;
    expect(await publicMain(["host", "--check-config"], deps)).toBe(0);
    expect(outputs.join("")).toBe(`Host config OK (read-only preset; plugins: ${readOnlyPreset().join(", ")}; 0 local procedures)\n`);
    await expect(publicMain(["host", "--config"], deps)).rejects.toThrow("usage: hx host [--config <file>] [--check-config]");

    // Fresh install: only the config module. disk is compiled in but off.
    const plain = start(config("modules.json", { modules: ["./weather.ts"] }));
    const plainKit = client(await plain.handler);
    try {
      await publicMain(["@lab", "weather", "reading", "--json"], plainKit.deps);
      expect(JSON.parse(plainKit.out())).toEqual({ degrees: 21 });
      await expect(publicMain(["@lab", "disk", "usage"], plainKit.deps))
        .rejects.toThrow('@lab: plugin "disk" is not enabled on this host; run "hx plugin enable disk" there');
      const direct = await plainKit.deps.fetch("http://100.64.0.1:7710/disk");
      expect(direct.status).toBe(404);
      expect(await direct.json()).toEqual({ error: "Not Found", hint: expect.stringContaining('hx plugin enable disk') });
      const rows: string[] = [];
      expect(await publicMain(["@lab", "plugin", "list", "--json"], { ...plainKit.deps, out: s => rows.push(s) })).toBe(0);
      expect(JSON.parse(rows.join(""))).toEqual([...OFFICIAL_PLUGINS].sort().map(plugin =>
        ({ node: "lab", plugin, version: "public-test", access: officialPlugins[plugin].access, risk: riskOf(officialPlugins[plugin].access), enabled: false, client: plainKit.deps.version })));
    } finally { plainKit.cleanup(); }

    // A local module gets ProcedureError and fail from the host's own SDK: status, error and hint reach the client.
    writeFileSync(join(dir, "sensor.ts"), sensor);
    const sensorHost = start(config("sensor.json", { modules: ["./sensor.ts"] }));
    const sensorKit = client(await sensorHost.handler);
    try {
      await expect(publicMain(["@lab", "sensor", "read"], sensorKit.deps)).rejects.toThrow("@lab: sensor read: Sensor offline (HTTP 503)\nhint: check the USB cable");
      await expect(publicMain(["@lab", "sensor", "reset", "--yes"], sensorKit.deps)).rejects.toThrow("@lab: sensor reset: Already resetting (HTTP 409)");
      expect(sensorHost.log.some(line => line.startsWith("ERROR"))).toBe(false);
    } finally { sensorKit.cleanup(); }

    // Enabled by name: the real disk module, no host-injected dependencies; the config module still works.
    const host = start(config("both.json", { plugins: ["disk"], modules: ["./weather.ts"] }));
    const handler = await host.handler;
    const kit = client(handler);
    try {
      const known = await (await kit.deps.fetch("http://100.64.0.1:7710/.well-known/hx")).json() as { contractGeneration: number; modules: object[]; plugins: object[] };
      expect(known.contractGeneration).toBe(1);
      // The host's catalog: every official plugin compiled in, its version (lockstep with the host build) and state.
      expect(known.plugins).toEqual(catalogStatus(["disk"], "public-test"));
      const installed: string[] = [];
      expect(await publicMain(["plugin", "list", "--json"], { ...kit.deps, version: "client-9", out: s => installed.push(s) })).toBe(0);
      expect(JSON.parse(installed.join(""))).toStrictEqual(catalogStatus(readOnlyPreset(), "client-9")
        .map(({ name, version, access, enabled }) => ({ plugin: name, version, access, risk: riskOf(access), enabled })));
      // The public client never names a path in the private repository.
      installed.length = 0;
      expect(await publicMain(["plugin", "list"], { ...kit.deps, version: "client-9", out: s => installed.push(s) })).toBe(0);
      expect(installed.join("")).toMatch(/^PLUGIN +VERSION +STATE +RISK\n(.+\n)*disk +client-9 +enabled +read-only\n/);
      expect(installed.join("")).not.toContain("CHANGELOG");
      const text: string[] = [];
      expect(await publicMain(["@lab", "plugin", "list"], { ...kit.deps, out: s => text.push(s) })).toBe(0);
      expect(text.join("")).toMatch(/^NODE +PLUGIN +VERSION +STATE +RISK\n(.+\n)*@lab +disk +public-test +enabled +read-only\n/);
      expect(text.join("")).toMatch(/\n@lab +gap +public-test +disabled +mutating\n/);
      expect(known.modules).toEqual([
        { name: "disk", origin: "plugin", hash: expect.stringMatching(/^[0-9a-f]{16}$/) },
        { name: "weather", origin: "module", hash: expect.stringMatching(/^[0-9a-f]{16}$/) },
      ]);
      await publicMain(["@lab", "disk", "usage", "--json"], kit.deps);
      const view = JSON.parse(kit.out()) as { rows: unknown[]; grouped: unknown[]; warnings: unknown[] };
      expect(Array.isArray(view.rows) && Array.isArray(view.grouped) && Array.isArray(view.warnings)).toBe(true);
      const listing: string[] = [];
      await publicMain(["@lab", "--json"], { ...kit.deps, out: s => listing.push(s) });
      expect(JSON.parse(listing.join("")).map((op: { module: string; action: string }) => `${op.module}.${op.action}`)).toEqual(["disk.usage", "weather.reading"]);

      // A fleet client sees an official plugin as the same contract: no drift warning.
      const [node] = await discover(kit.deps);
      expect(node?.contractMismatch).toBe(false);

      // Only the node's owner gets through the gate.
      host.state.caller = "someone@example.test";
      const other = await handler(addressed("http://100.64.0.1:7710/temperature"), { requestIP: () => ({ address: "100.64.0.9", port: 1 }) });
      expect(other.status).toBe(403);
    } finally { kit.cleanup(); }

    for (const stop of stops) stop.abort();
    expect(await host.done).toBe(0);
    expect(host.log).toContain("hx host public-test for lab listening on 100.64.0.1:7710");
  } finally {
    for (const stop of stops) stop.abort();
    base.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("browser requests cannot reach the host: DNS rebinding and cross-origin requests are refused before identity", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hx-public-guard-"));
  const net = fakeTailnet();
  const stop = new AbortController();
  const base = makeKit();
  let calls = 0;
  writeFileSync(join(dir, "lamp.ts"), `
    import { defineModule } from "@hx-exec/sdk";
    export const procedures = defineModule("lamp", [{
      action: "toggle", summary: "Toggle", method: "POST", path: "/lamp",
      hx: { readOnly: false, scope: "actions" }, response: { type: "object" },
      handler: async () => { globalThis.lampCalls = (globalThis.lampCalls ?? 0) + 1; return { on: true }; },
    }]);
  `);
  writeFileSync(join(dir, "host.json"), JSON.stringify({ plugins: ["disk"], modules: ["./lamp.ts"] }));
  const done = publicHostCommand({ ...base.deps, platform: "linux", version: "t", env: {}, signal: stop.signal }, { config: join(dir, "host.json"), check: false }, net.io);
  const handler = await net.handler;
  const g = globalThis as { lampCalls?: number };
  g.lampCalls = 0;
  const send = async (headers: Record<string, string>, method = "POST", path = "/lamp") => {
    const request = new Request(`http://100.64.0.1:7710${path}`, { method, headers: { "content-type": "text/plain", ...headers }, ...(method === "POST" ? { body: "{}" } : {}) });
    const response = await handler(request, { requestIP: () => ({ address: "100.64.0.2", port: 4321 }) });
    calls = g.lampCalls ?? 0;
    return response.status;
  };
  try {
    // DNS rebinding: the page's own name resolves to the host; the Host header still names the attacker.
    for (const host of ["evil.example:7710", "evil.example", "100.64.0.1:80", "100.64.0.1", "lab.evil.example:7710"]) {
      expect(await send({ host })).toBe(421);
    }
    expect(await send({})).toBe(421);
    // Cross-origin browser requests: a form POST, a fetch, an opaque origin, a no-cors GET, even same-site.
    for (const headers of <Record<string, string>[]>[
      { origin: "https://evil.example" }, { origin: "null" }, { origin: "http://100.64.0.1:7710" },
      { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { "sec-fetch-site": "same-origin" },
    ]) expect(await send({ host: "100.64.0.1:7710", ...headers })).toBe(403);
    expect(await send({ host: "100.64.0.1:7710", "sec-fetch-site": "cross-site" }, "GET", "/disk")).toBe(403);
    // None of it reached identity or a handler.
    expect(net.state.whois).toBe(0);
    expect(calls).toBe(0);

    // hx clients address the host by Tailscale IP, node name or MagicDNS name; a typed URL is a navigation.
    for (const host of ["100.64.0.1:7710", "lab:7710", "LAB:7710", "lab.tail1234.ts.net:7710", "lab.tail1234.ts.net.:7710"]) {
      expect(await send({ host })).toBe(200);
    }
    expect(await send({ host: "100.64.0.1:7710", "sec-fetch-site": "none" }, "GET", "/.well-known/hx")).toBe(200);
    expect(calls).toBe(5);
  } finally {
    stop.abort();
    await done;
    base.cleanup();
    rmSync(dir, { recursive: true, force: true });
    delete g.lampCalls;
  }
});

test("a fresh public host serves the read-only preset", async () => {
  const net = fakeTailnet();
  const stop = new AbortController();
  const base = makeKit();
  const done = publicHostCommand({ ...base.deps, platform: "linux", version: "t", env: {}, signal: stop.signal }, { check: false }, net.io);
  const kit = client(await net.handler);
  try {
    const known = await (await kit.deps.fetch("http://100.64.0.1:7710/.well-known/hx")).json() as { modules: { name: string; origin: string }[] };
    expect(known.modules.map(m => `${m.name}:${m.origin}`)).toEqual(readOnlyPreset().map(name => `${name}:plugin`));
    // logs is in the preset but reads nothing until the owner allows units.
    expect(readOnlyPreset()).toContain("logs");
    const refused = await kit.deps.fetch("http://100.64.0.1:7710/logs?unit=demo");
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toContain('"settings": {"logs": {"units": ["demo.service"]}}');
  } finally {
    stop.abort();
    await done;
    kit.cleanup();
    base.cleanup();
  }
});

test("the disk plugin is the disk module, and loads by file path with nothing injected", async () => {
  expect(Object.keys(officialPlugins).sort()).toEqual([...OFFICIAL_PLUGINS].sort());
  for (const [name, plugin] of Object.entries(officialPlugins)) {
    const procedures = plugin.procedures();
    expect(procedures.every(p => p.module === name)).toBe(true);
    if (plugin.access === "read") expect(procedures.every(p => p.hx.readOnly)).toBe(true);
  }
  expect(readOnlyPreset()).toEqual(OFFICIAL_PLUGINS.filter(name => officialPlugins[name].access === "read"));
  expect(readOnlyPreset()).toContain("disk");
  expect(readOnlyPreset()).not.toContain("power");
  expect(readOnlyPreset()).not.toContain("wake");
  const unused = (): never => { throw new Error("unused"); };
  const strip = (ps: { handler: unknown }[]) => ps.map(({ handler: _, ...p }) => p);
  const byPath = await import("../modules/disk/index.ts");
  expect(strip(byPath.procedures)).toEqual(strip(diskModule({ readMounts: unused, statfs: unused, timeout: unused })));
  expect(strip(officialPlugins.disk.procedures())).toEqual(strip(byPath.procedures));
  expect(disabledRoutes([]).get("GET /disk")).toContain('plugin "disk" is not enabled');
  expect(disabledRoutes([...OFFICIAL_PLUGINS]).size).toBe(0);
  for (const route of ["POST /gap/add", "GET /gap", "GET /gap/show", "POST /gap/close"])
    expect(disabledRoutes([]).get(route)).toContain('plugin "gap" is not enabled');
  expect(readOnlyPreset()).not.toContain("gap");
});

test("every official plugin loads by file path with the catalog's schema, whatever its settings", async () => {
  const strip = (ps: { handler: unknown }[]) => ps.map(({ handler: _, ...p }) => p);
  for (const name of OFFICIAL_PLUGINS) {
    const byPath = await import(`../modules/${name}/index.ts`) as { procedures?: { handler: unknown; module: string }[] };
    // A plugin without defaults never loads by path: it has only the catalog entry, with explicit settings.
    if ((officialPlugins[name] as CatalogEntry).requiresSettings) { expect(byPath.procedures).toBeUndefined(); continue; }
    expect(strip(byPath.procedures!)).toEqual(strip(officialPlugins[name].procedures()));
  }
});

test("host config settings reach the named plugin; settings for a plugin not listed are refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hx-plugin-settings-"));
  const seen: unknown[] = [];
  const catalog = { echo: { summary: "Echo", access: "write" as const, changelog: "x",
    procedures: (settings?: unknown) => {
      seen.push(settings);
      if (settings !== undefined && (typeof settings !== "object" || !settings || !("word" in settings))) throw new Error("expected {word}");
      return [{ module: "echo", action: "say", summary: "Say", method: "GET" as const, path: "/echo",
        hx: { readOnly: true, scope: "read" }, response: { type: "object" }, handler: async () => ({ word: (settings as { word?: string })?.word }) }];
    } } };
  const write = (body: object) => { const file = join(dir, "host.json"); writeFileSync(file, JSON.stringify(body)); return file; };
  try {
    const loaded = await loadHostConfig(write({ plugins: ["echo"], settings: { echo: { word: "hi" } } }), [], { catalog });
    expect(seen).toEqual([{ word: "hi" }]);
    expect(await loaded.procedures[0]!.handler({} as never)).toEqual({ word: "hi" });
    await expect(loadHostConfig(write({ plugins: [], settings: { echo: { word: "hi" } } }), [], { catalog }))
      .rejects.toThrow('settings for "echo", which is not in "plugins"');
    await expect(loadHostConfig(write({ plugins: ["echo"], settings: { echo: 3 } }), [], { catalog }))
      .rejects.toThrow('plugin "echo" settings: expected {word}');
    await expect(loadHostConfig(write({ plugins: ["echo"], settings: [] }), [], { catalog })).rejects.toThrow("expected {");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("every official plugin has a version (lockstep with core until set) and a dated changelog", async () => {
  for (const [name, plugin] of Object.entries(officialPlugins) as [string, CatalogEntry][]) {
    expect(pluginVersion(plugin, "2026.12.14-abc1234")).toBe(plugin.version ?? "2026.12.14-abc1234");
    // `changelog` is the path in the source repository; the file sits beside the plugin in this package.
    expect(plugin.changelog.endsWith(`/modules/${name}/CHANGELOG.md`)).toBe(true);
    const text = await Bun.file(join(import.meta.dir, "../modules", name, "CHANGELOG.md")).text();
    expect(text.startsWith(`# ${name} plugin changelog\n`)).toBe(true);
    const dates = [...text.matchAll(/^## (\d{4}\.\d{2}\.\d{2})$/gm)].map(m => m[1]!);
    expect(dates.length).toBeGreaterThan(0);
    expect(dates).toEqual([...dates].sort().reverse());
    for (const section of text.split(/^## /m).slice(1)) expect(section).toMatch(/^- \S/m);
  }
  expect(pluginVersion({ version: "1.2.0" }, "2026.12.14-abc1234")).toBe("1.2.0");
  expect(catalogStatus(["disk"], "core-1")).toContainEqual({ name: "disk", version: "core-1", access: "read", enabled: true });
  expect(catalogStatus(["disk"], "core-1").filter(p => p.enabled).map(p => p.name)).toEqual(["disk"]);
});

test("plugin list on a host that advertises no catalog, and with malformed entries", async () => {
  const older = createCoreApp({ node: "lab", version: "old", procedures: [], onError: e => { throw e; } });
  const kit = client(request => older(request, "100.64.0.2"));
  try {
    expect(await pluginCommand({ selector: "lab", rest: ["plugin", "list"], json: true, direct: true }, kit.deps)).toBe(0);
    expect(JSON.parse(kit.out())).toEqual([{ node: "lab", status: "no plugin catalog (older hx host)" }]);
    expect(await pluginCommand({ selector: "lab", rest: ["plugin", "list"], json: false, direct: true }, kit.deps)).toBe(0);
    expect(kit.out()).toEndWith("]\n@lab: no plugin catalog (older hx host)\n");
    expect(await pluginCommand({ rest: ["plugin"], json: true, direct: true }, kit.deps)).toBe(2);
    expect(kit.err()).toContain("usage: hx [@<node>|@all] plugin list");
  } finally { kit.cleanup(); }
  const hostile = createCoreApp({ node: "lab", version: "x", procedures: [], onError: e => { throw e; },
    plugins: [{ name: "disk", version: "1\u001b[2J", access: "read", enabled: true }, { name: "Bad Name", version: "1", access: "read", enabled: true },
      { name: "lamp", version: "2", access: "write", enabled: false }] });
  const kit2 = client(request => hostile(request, "100.64.0.2"));
  try {
    await pluginCommand({ selector: "lab", rest: ["plugin", "list"], json: true, direct: true }, kit2.deps);
    expect(JSON.parse(kit2.out())).toEqual([{ node: "lab", plugin: "lamp", version: "2", access: "write", risk: "mutating", enabled: false, client: null }]);
    await pluginCommand({ selector: "lab", rest: ["plugin", "list"], json: false, direct: true }, kit2.deps);
    expect(kit2.out()).toEndWith("]\nNODE  PLUGIN  VERSION  STATE     RISK\n@lab  lamp    2        disabled  mutating\n");
  } finally { kit2.cleanup(); }
});

test("no procedure may serve below /.well-known/hx", () => {
  const route = (path: string) => [{ module: "x", action: "y", summary: "s", method: "GET" as const, path,
    hx: { readOnly: true, scope: "read" }, response: {}, handler: async () => ({}) }];
  for (const path of ["/.well-known/hx", "/.well-known/hx/openapi.json", "/.well-known/hx/extra"]) {
    expect(() => checkProcedures(route(path))).toThrow("/.well-known/hx is reserved");
  }
  expect(() => checkProcedures(route("/.well-known/hxy"))).not.toThrow();
});

/** Each official plugin, enabled with its settings on a public host bundle, called through the public client. */
const pluginCalls: { plugin: string; settings?: unknown; calls: { args: string[]; check: (json: unknown) => void }[] }[] = [
  { plugin: "specs", calls: [{ args: ["specs", "collect", "--section", "system"], check: json => {
    const view = json as { node: string; sections: Record<string, unknown> };
    expect(view.node).toBe("lab");
    expect(Object.keys(view.sections)).toEqual(["system"]);
  } }] },
  { plugin: "gpu", calls: [{ args: ["gpu", "devices"], check: json => {
    const view = json as { cards: unknown[]; warnings: unknown[] };
    expect(Array.isArray(view.cards) && Array.isArray(view.warnings)).toBe(true);
  } }] },
  { plugin: "health", settings: { diskWarnPct: 95, diskFailPct: 99, ignoreUnits: ["example.service"] }, calls: [{ args: ["health", "check"], check: json => {
    const view = json as { status: string; checks: { check: string; status: string }[] };
    expect(["ok", "warn", "fail"]).toContain(view.status);
    expect(view.checks.length).toBeGreaterThan(0);
  } }] },
  // A protected host refuses before any probe; nothing is ever scheduled here.
  { plugin: "power", settings: { protected: true, actions: ["suspend", "reboot"] }, calls: [{ args: ["power", "plan", "--action", "reboot"], check: json => {
    expect(json).toEqual({ node: "lab", action: "reboot", force: false, protected: true, allowed: false, delaySeconds: 3, token: null,
      checks: [{ check: "Protected host", state: "blocked", detail: expect.any(String) }] });
  } }] },
  // Loopback stands in for a LAN broadcast address: the packets go nowhere that listens.
  { plugin: "wake", settings: { targets: { desk: { mac: "02-00-00-00-00-01", broadcast: "127.0.0.1" } }, packets: 1 }, calls: [
    { args: ["wake", "targets"], check: json => expect(json).toEqual({ targets: [{ name: "desk", mac: "02:00:00:00:00:01", broadcast: "127.0.0.1", port: 9 }] }) },
    { args: ["wake", "send", "--target", "desk", "--yes"], check: json => expect(json).toEqual({ target: "desk", mac: "02:00:00:00:00:01", packets: 1 }) },
  ] },
];

test("official plugins end to end on a public host bundle", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hx-public-plugins-"));
  const base = makeKit();
  const stop = new AbortController();
  try {
    const { publicMain, publicHostCommand } = await import(bundle(dir)) as typeof import("../src/public.ts");
    const settings = Object.fromEntries(pluginCalls.flatMap(p => p.settings === undefined ? [] : [[p.plugin, p.settings]]));
    writeFileSync(join(dir, "host.json"), JSON.stringify({ plugins: pluginCalls.map(p => p.plugin), settings }));
    const net = fakeTailnet();
    const done = publicHostCommand({ ...base.deps, platform: "linux", version: "e2e", env: {}, signal: stop.signal, out: () => {} },
      { config: join(dir, "host.json"), check: false }, net.io);
    const kit = client(await net.handler);
    try {
      const [node] = await discover(kit.deps);
      expect(node?.contractMismatch ?? false).toBe(false);
      for (const { calls } of pluginCalls) for (const call of calls) {
        const out: string[] = [];
        expect(await publicMain(["@lab", ...call.args, "--json"], { ...kit.deps, out: s => out.push(s) })).toBe(0);
        call.check(JSON.parse(out.join("")));
      }
    } finally {
      stop.abort();
      await done;
      kit.cleanup();
    }
  } finally {
    stop.abort();
    base.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60000);
