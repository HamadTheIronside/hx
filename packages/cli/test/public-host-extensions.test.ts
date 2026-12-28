// What the public host gives trusted local plugins beyond procedures: an operator account for operator-only
// procedures, raw routes, per-route timeout and body limits, and background work stopped on shutdown.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import type { Procedure } from "@hx-exec/sdk";
import { loadHostConfig } from "../src/host/config.ts";
import { createCoreApp, MAX_BODY_BYTES, type HostFetch, type HostIO } from "../src/host/core.ts";
import { lookupAccount, operatorIdentity } from "../src/host/operator-exec.ts";
import { publicHostCommand } from "../src/host/public-host.ts";
import type { Whois } from "../src/host/localapi.ts";
import type { Deps } from "../src/types.ts";
import { makeKit } from "./helpers.ts";

const OWNER = "owner@example.test";
const dirs: string[] = [];
const kits: { cleanup: () => void }[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const kit of kits.splice(0)) kit.cleanup();
});
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), "hx-host-ext-")); dirs.push(dir); return dir; };
const kit = () => { const k = makeKit(); kits.push(k); return k; };
const file = (dir: string, name: string, text: string) => { writeFileSync(join(dir, name), text); return join(dir, name); };
const config = (dir: string, body: object) => file(dir, "host.json", JSON.stringify(body));

/** A public host on a fake tailnet. `who` is what whois says about the caller; `serve` sees the listener options. */
function startPublic(configFile: string, deps: Partial<Deps> = {}) {
  const listening = Promise.withResolvers<HostFetch>();
  const served: Parameters<HostIO["serve"]>[0][] = [];
  const state: { who: Whois; whois: number } = { who: { UserProfile: { LoginName: OWNER } }, whois: 0 };
  const log: string[] = [];
  const io: HostIO = {
    now: () => 1, log: line => log.push(line),
    localapi: {
      status: async () => ({ BackendState: "Running", Self: { HostName: "lab", UserID: 1, TailscaleIPs: ["100.64.0.1"] }, User: { 1: { LoginName: OWNER } } }),
      whois: async () => (state.whois++, { status: 200, body: state.who }),
    },
    serve(options) { served.push(options); listening.resolve(options.fetch); return { port: options.port, stop: () => {} }; },
    sleep: (_, signal) => new Promise(done => signal.aborted ? done() : signal.addEventListener("abort", () => done(), { once: true })),
  };
  const stop = new AbortController();
  const done = publicHostCommand({ ...kit().deps, platform: "linux", version: "t", env: {}, signal: stop.signal, ...deps }, { config: configFile, check: false }, io);
  // The gate reuses an accepted peer address for a while: a different caller needs its own address.
  const send = async (path: string, init: RequestInit = {}, peer = "100.64.0.2") => {
    const fetch = await Promise.race([listening.promise, done.then(() => { throw new Error(`host exited: ${log.join("\n")}`); })]);
    const request = new Request(`http://100.64.0.1:7710${path}`, init);
    request.headers.set("host", "100.64.0.1:7710");
    return fetch(request, { requestIP: () => ({ address: peer, port: 4321 }) });
  };
  return { send, state, log, served, done, stop: () => stop.abort() };
}

const operatorPlugin = `
  import { defineModule } from "@hx-exec/sdk";
  export const procedures = defineModule("whoami", [{
    action: "show", summary: "Who runs operator work", method: "GET", path: "/whoami", operatorOnly: true, timeoutSeconds: 240,
    hx: { readOnly: true, scope: "read" }, response: { type: "object" },
    handler: async ({ runOperator }) => {
      if (!runOperator) throw new Error("Operator unavailable");
      return runOperator(async io => ({ home: io.home, user: (await io.exec(["id", "-un"])).stdout.trim(), cwd: (await io.exec(["pwd"])).stdout.trim() }));
    },
  }]);
`;

test("an operator-only procedure needs an operator account in the config", async () => {
  const dir = tempDir();
  file(dir, "whoami.ts", operatorPlugin);
  const k = kit();
  await expect(publicHostCommand(k.deps, { config: config(dir, { modules: ["./whoami.ts"] }), check: true }))
    .rejects.toThrow(`whoami.show is operator-only; name the account it runs as in "operator"`);
  expect(await publicHostCommand(k.deps, { config: config(dir, { schemaVersion: 3, modules: ["./whoami.ts"], operator: { user: "alice", home: "/home/alice" } }), check: true })).toBe(0);
  expect(k.out()).toBe("Host config OK (plugins: none; 1 local procedures; operator: alice)\n");
});

test("the operator account must exist, not be root, match its home, and the host must run as root or as it", () => {
  const alice = { user: "alice", home: "/home/alice" };
  const account = { uid: 1000, gid: 1000, home: "/home/alice" };
  expect(operatorIdentity(alice, account, 0)).toEqual({ uid: 1000, gid: 1000 });
  expect(operatorIdentity(alice, account, 1000)).toBeUndefined();
  expect(() => operatorIdentity(alice, undefined, 0)).toThrow("no such account");
  expect(() => operatorIdentity(alice, { ...account, uid: 0 }, 0)).toThrow("must not be root");
  expect(() => operatorIdentity(alice, { ...account, home: "/srv/alice" }, 0)).toThrow("home is /srv/alice, not /home/alice");
  expect(() => operatorIdentity(alice, account, 1001)).toThrow("must run as root or as alice");
});

// Runs `id` and `pwd` as this test's own account: the host runs as the operator, so nothing changes identity.
test.skipIf(process.getuid?.() === 0)("operator work runs as the operator account, for the node owner only, checked fresh on every call", async () => {
  const dir = tempDir();
  file(dir, "whoami.ts", operatorPlugin);
  const me = userInfo().username;
  const home = lookupAccount(me)!.home;
  const host = startPublic(config(dir, { schemaVersion: 3, modules: ["./whoami.ts"], operator: { user: me, home }, allowedLogins: { "friend@example.test": "write" } }));
  try {
    const first = await host.send("/whoami");
    expect(await first.json()).toEqual({ home, user: me, cwd: home });
    await host.send("/whoami");
    expect(host.state.whois).toBe(2);
    // The route asks for a longer idle timeout than the host's own.
    expect(host.served[0]!.timeoutFor!("GET", "/whoami")).toBe(240);
    // An allowed login with the write ceiling is still not the owner; a tagged node never is.
    host.state.who = { UserProfile: { LoginName: "friend@example.test" } };
    expect((await host.send("/whoami")).status).toBe(403);
    host.state.who = { Node: { Name: "ci.", Tags: ["tag:ci"] }, UserProfile: { LoginName: OWNER } };
    expect((await host.send("/whoami")).status).toBe(403);
  } finally {
    host.stop();
    await host.done;
  }
});

test("a host whose operator account does not exist refuses to start", async () => {
  const dir = tempDir();
  file(dir, "whoami.ts", operatorPlugin);
  const host = startPublic(config(dir, { schemaVersion: 3, modules: ["./whoami.ts"], operator: { user: "hx-no-such-user", home: "/nonexistent" } }));
  await expect(host.done).rejects.toThrow("operator hx-no-such-user: no such account");
});

const relayPlugin = `
  import { defineModule } from "@hx-exec/sdk";
  export const procedures = defineModule("relay", [{
    action: "status", summary: "Relay status", method: "GET", path: "/relay/status",
    hx: { readOnly: true, scope: "read" }, response: { type: "object" }, handler: async () => ({ ok: true }),
  }, {
    action: "note", summary: "Take a note", method: "POST", path: "/relay/note",
    hx: { readOnly: false, scope: "actions" }, body: { type: "object" }, response: { type: "object" },
    handler: async ({ request }) => ({ bytes: (await request.text()).length }),
  }]);
  export const routes = [{
    prefix: "/relay", maxBodyBytes: 100000, timeoutSeconds: 0,
    handler: async (request, { node, peer }) => Response.json({ method: request.method, path: new URL(request.url).pathname, node, peer,
      bytes: request.body ? (await request.arrayBuffer()).byteLength : 0 }),
  }];
`;

test("raw routes: unadvertised, behind procedures, write ceiling only, with their own body limit and timeout", async () => {
  const dir = tempDir();
  file(dir, "relay.ts", relayPlugin);
  const configFile = config(dir, { schemaVersion: 3, modules: ["./relay.ts"], allowedLogins: { "reader@example.test": "read" } });
  const k = kit();
  expect(await publicHostCommand(k.deps, { config: configFile, check: true })).toBe(0);
  expect(k.out()).toBe("Host config OK (plugins: none; 2 local procedures; 1 routes; allowed: reader@example.test (read))\n");
  const host = startPublic(configFile);
  try {
    // A procedure on the same prefix wins; everything else below the prefix reaches the route.
    expect(await (await host.send("/relay/status")).json()).toEqual({ ok: true });
    expect(await (await host.send("/relay/gpu/asr?x=1", { method: "PUT", body: "abc" })).json())
      .toEqual({ method: "PUT", path: "/relay/gpu/asr", node: "lab", peer: "100.64.0.2", bytes: 3 });
    expect((await (await host.send("/relay")).json() as { path: string }).path).toBe("/relay");
    expect((await host.send("/relayed")).status).toBe(404);
    // Not in the documents.
    const openapi = await (await host.send("/.well-known/hx/openapi.json")).json() as { paths: Record<string, unknown> };
    expect(Object.keys(openapi.paths).sort()).toEqual(["/relay/note", "/relay/status"]);
    // The listener allows the largest limit (Bun enforces it); every other request is still held to its own here.
    expect(host.served[0]!.maxBody).toBe(100000);
    expect(host.served[0]!.timeoutFor!("POST", "/relay/x")).toBe(0);
    expect(host.served[0]!.timeoutFor!("GET", "/relay/status")).toBeUndefined();
    const big = "x".repeat(MAX_BODY_BYTES + 1);
    expect((await (await host.send("/relay/upload", { method: "POST", body: big })).json() as { bytes: number }).bytes).toBe(big.length);
    const refused = await host.send("/relay/note", { method: "POST", body: big, headers: { "content-type": "application/json" } });
    expect(refused.status).toBe(413);
    // A read-only caller reaches read procedures but no raw route.
    host.state.who = { UserProfile: { LoginName: "reader@example.test" } };
    expect((await host.send("/relay/status", {}, "100.64.0.3")).status).toBe(200);
    expect((await host.send("/relay/anything", {}, "100.64.0.3")).status).toBe(403);
  } finally {
    host.stop();
    await host.done;
  }
});

test("a body is never held to a limit when no route accepts more than the host's own", async () => {
  const app = createCoreApp({ node: "lab", version: "t", onError: e => { throw e; }, procedures: [{
    module: "echo", action: "say", summary: "Say", method: "POST", path: "/echo", hx: { readOnly: false, scope: "actions" }, response: {},
    handler: async ({ request }) => ({ text: await request.text() }),
  } satisfies Procedure] });
  expect(app.maxBody).toBe(MAX_BODY_BYTES);
  expect(await (await app(new Request("http://x/echo", { method: "POST", body: "hi" }))).json()).toEqual({ text: "hi" });
});

test("plugin files: routes and start are checked when the config loads", async () => {
  const dir = tempDir();
  let n = 0;
  // A fresh file name each time: an imported path is cached for the life of the process.
  const load = (source: string) => { const name = `m${n++}.ts`; file(dir, name, source); return loadHostConfig(config(dir, { modules: [`./${name}`] }), []); };
  const route = (fields: string) => `export const routes = [{ ${fields}, handler: async () => new Response("") }];`;
  for (const prefix of ["relay", "/relay/", "/.well-known/hx", "/.well-known/hx/x", "/a//b", "/a?b", "/"]) {
    await expect(load(route(`prefix: ${JSON.stringify(prefix)}`))).rejects.toThrow("expected routes to be");
  }
  for (const limit of ["timeoutSeconds: -1", "timeoutSeconds: 1.5", "maxBodyBytes: 0", `maxBodyBytes: "1"`]) {
    await expect(load(route(`prefix: "/a", ${limit}`))).rejects.toThrow("expected routes to be");
  }
  await expect(load(`export const routes = [{ prefix: "/a", handler: async () => new Response("") }, { prefix: "/a", handler: async () => new Response("") }];`))
    .rejects.toThrow("route /a is served twice");
  await expect(load(`export const start = 1; ${route(`prefix: "/a"`)}`)).rejects.toThrow("expected start to be a function");
  await expect(load(`export const start = () => {};`)).rejects.toThrow("expected a nonempty named procedures, routes or jobs export");
  await expect(load(`export const procedures = [{ module: "a", action: "b", summary: "s", method: "GET", path: "/a", hx: { readOnly: true, scope: "read" },
    response: {}, timeoutSeconds: -5, handler: async () => ({}) }];`)).rejects.toThrow("expected a named procedures export");
  const loaded = await load(`export const start = () => {}; ${route(`prefix: "/a", timeoutSeconds: 0, maxBodyBytes: 10`)}`);
  expect(loaded.routes.map(r => r.prefix)).toEqual(["/a"]);
  expect(loaded.starts.length).toBe(1);
  expect(loaded.local).toBe(0);
});

test("start runs with the host and the host waits for it to stop; --check-config never starts it", async () => {
  const dir = tempDir();
  const g = globalThis as { watcher?: string[] };
  g.watcher = [];
  file(dir, "watch.ts", `
    export const routes = [{ prefix: "/watch", handler: async () => Response.json(globalThis.watcher) }];
    export async function start(signal) {
      globalThis.watcher.push("started");
      await new Promise(done => signal.addEventListener("abort", done, { once: true }));
      await Promise.resolve();
      globalThis.watcher.push("stopped");
    }
  `);
  file(dir, "broken.ts", `
    export const routes = [{ prefix: "/broken", handler: async () => new Response("") }];
    export async function start() { throw new Error("watcher failed"); }
  `);
  const configFile = config(dir, { modules: ["./watch.ts", "./broken.ts"] });
  try {
    expect(await publicHostCommand(kit().deps, { config: configFile, check: true })).toBe(0);
    expect(g.watcher).toEqual([]);
    const host = startPublic(configFile);
    expect(await (await host.send("/watch")).json()).toEqual(["started"]);
    host.stop();
    expect(await host.done).toBe(0);
    expect(g.watcher).toEqual(["started", "stopped"]);
    expect(host.log.some(line => line.startsWith("ERROR") && line.includes("watcher failed"))).toBe(true);
  } finally { delete g.watcher; }
});

test("the catalog counts an official name served by a local plugin as enabled", async () => {
  const dir = tempDir();
  file(dir, "logs.ts", `import { defineModule } from "@hx-exec/sdk";
    export const procedures = defineModule("logs", [{ action: "mine", summary: "Mine", method: "GET", path: "/logs/mine",
      hx: { readOnly: true, scope: "read" }, response: { type: "object" }, handler: async () => ({}) }]);`);
  const host = startPublic(config(dir, { plugins: ["disk"], modules: ["./logs.ts"] }));
  const { plugins } = await (await host.send("/.well-known/hx")).json() as { plugins: { name: string; enabled: boolean }[] };
  expect(plugins.filter(p => p.enabled).map(p => p.name)).toEqual(["disk", "logs"]);
  host.stop();
  await host.done;
});
