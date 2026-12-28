// hx 0.2 host foundations: allowedLogins with read/write ceilings (tagged peers and tagged hosts), host config
// schema versions and migration, and the boot service (hx host install / uninstall / status).
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoreApp, type HostFetch, type HostIO } from "../src/host/core.ts";
import { HOST_CONFIG_SCHEMA, migrateHostConfig } from "../src/host/config-schema.ts";
import { loadHostConfig } from "../src/host/config.ts";
import { createGate, type AllowedLogins } from "../src/host/gate.ts";
import { hostService, hostUnit, MARKER, parseUnit, serviceOptions, systemdWord, UPDATE_SERVICE_PATH, UPDATE_TIMER_PATH, USER_COMMENT, type ServiceIO } from "../src/host/host-service.ts";
import { callerIdentity, selfIdentity, type LocalApi, type LocalStatus, type Whois } from "../src/host/localapi.ts";
import { procPeerUid, uidFromLsof, uidFromProcNet } from "../src/host/peer-uid.ts";
import { publicHostCommand } from "../src/host/public-host.ts";
import { UNIT_PATH } from "../src/host/service.ts";
import type { Deps } from "../src/types.ts";
import { makeKit } from "./helpers.ts";

const OWNER = "owner@example.com";
const dirs: string[] = [];
const kits: { cleanup: () => void }[] = [];
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), "hx-host-access-")); dirs.push(dir); return dir; };
const kitFor = (...args: Parameters<typeof makeKit>) => { const kit = makeKit(...args); kits.push(kit); return kit; };
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const kit of kits.splice(0)) kit.cleanup();
});

const self = (tags?: string[]): LocalStatus => ({
  BackendState: "Running",
  Self: { HostName: "lab", DNSName: "lab.tail.ts.net.", UserID: 1, TailscaleIPs: ["100.64.0.1"], ...(tags ? { Tags: tags } : {}) },
  User: { 1: { LoginName: OWNER } },
});
const user = (login: string): Whois => ({ Node: { Name: "laptop.", Tags: null }, UserProfile: { LoginName: login } });
// A tagged node's profile is the shared "tagged-devices" user; a crafted one may even show a real login.
const tagged = (tags: string[], login = "tagged-devices"): Whois => ({ Node: { Name: "ci.", Tags: tags }, UserProfile: { LoginName: login } });

function gateWith(peers: Record<string, Whois>, allowedLogins?: AllowedLogins, status = self(), extra: Partial<Parameters<typeof createGate>[0]> = {}) {
  const seen: { ip: string; ceiling: string }[] = [];
  const whois: string[] = [];
  const gate = createGate({
    now: () => 0, ...(allowedLogins ? { allowedLogins } : {}), ...extra,
    localapi: { status: async () => status, whois: async addr => { whois.push(addr); const body = peers[addr.replace(/:\d+$/, "")]; return body ? { status: 200, body } : { status: 404 }; } },
    handle: (_r, ip, ceiling) => (seen.push({ ip, ceiling }), Response.json({ ceiling })),
  });
  const call = async (ip: string, path = "/x") => {
    const res = await gate(new Request(`http://100.64.0.1:7710${path}`), { requestIP: () => ({ address: ip, port: 1 }) });
    return { status: res.status, body: await res.json() as { ceiling?: string; error?: string } };
  };
  return { call, seen, whois };
}

describe("identity port", () => {
  test("selfIdentity: running and the lowercase owner; a tagged or stopped node has none", () => {
    expect(selfIdentity(self())).toEqual({ running: true, owner: OWNER });
    expect(selfIdentity({ ...self(), User: { 1: { LoginName: " Owner@Example.com " } } })).toEqual({ running: true, owner: OWNER });
    expect(selfIdentity(self(["tag:server"]))).toEqual({ running: true });
    expect(selfIdentity({ ...self(), BackendState: "NeedsLogin" })).toEqual({ running: false });
    expect(selfIdentity(undefined)).toEqual({ running: false });
  });

  test("callerIdentity: lowercase login and tags; a missing node or profile yields nothing to admit", () => {
    expect(callerIdentity(user(" Friend@Example.com"))).toEqual({ node: true, login: "friend@example.com", tags: [] });
    expect(callerIdentity(tagged(["tag:CI"], OWNER))).toEqual({ node: true, login: OWNER, tags: ["tag:ci"] });
    expect(callerIdentity({})).toEqual({ node: false, login: "", tags: [] });
  });

  test("the gate needs only the LocalApi port: a static peer table (another network's provider) drives it", async () => {
    // What a non-Tailscale provider would implement: a fixed owner and an address -> login table.
    const table: Record<string, string> = { "100.64.0.9": OWNER, "100.64.0.2": "friend@example.com" };
    const port: LocalApi = {
      status: async () => self(),
      whois: async addr => { const login = table[addr.replace(/:\d+$/, "")]; return login ? { status: 200, body: { Node: {}, UserProfile: { LoginName: login } } } : { status: 404 }; },
    };
    const gate = createGate({ localapi: port, now: () => 0, allowedLogins: { "friend@example.com": "read" }, handle: (_r, _ip, ceiling) => Response.json({ ceiling }) });
    const call = (ip: string) => gate(new Request("http://100.64.0.1:7710/x"), { requestIP: () => ({ address: ip, port: 1 }) });
    expect(await (await call("100.64.0.9")).json()).toEqual({ ceiling: "write" });
    expect(await (await call("100.64.0.2")).json()).toEqual({ ceiling: "read" });
    expect((await call("100.64.0.7")).status).toBe(403);
  });
});

describe("allowedLogins at the gate", () => {
  test("without allowedLogins only the owner gets in, with the write ceiling (0.1 behaviour)", async () => {
    const g = gateWith({ "100.64.0.9": user("OWNER@example.com"), "100.64.0.2": user("friend@example.com") });
    expect(await g.call("100.64.0.9")).toEqual({ status: 200, body: { ceiling: "write" } });
    expect((await g.call("100.64.0.2")).status).toBe(403);
  });

  test("an allowed login gets its ceiling; logins compare case-insensitively; others are still refused", async () => {
    const g = gateWith({ "100.64.0.2": user("Friend@Example.com"), "100.64.0.3": user("helper@example.com"), "100.64.0.4": user("stranger@example.com") },
      { "friend@example.com": "read", "HELPER@example.com": "write" });
    expect(await g.call("100.64.0.2")).toEqual({ status: 200, body: { ceiling: "read" } });
    expect(await g.call("100.64.0.3")).toEqual({ status: 200, body: { ceiling: "write" } });
    expect((await g.call("100.64.0.4")).status).toBe(403);
  });

  test("tagged refusal: a tagged peer is refused unless one of its tags is allowed, whatever login its profile shows", async () => {
    const peers = { "100.64.0.5": tagged(["tag:ci"]), "100.64.0.6": tagged(["tag:other"], OWNER), "100.64.0.7": tagged(["tag:ci"], "friend@example.com") };
    const none = gateWith(peers);
    for (const ip of Object.keys(peers)) expect(await none.call(ip)).toEqual({ status: 403, body: { error: "tagged nodes are not allowed" } });
    expect(none.seen).toEqual([]);
    // The tag admits it; a login entry never admits a tagged node, not even the owner's login.
    const some = gateWith(peers, { "tag:CI": "read", "friend@example.com": "write" });
    expect(await some.call("100.64.0.5")).toEqual({ status: 200, body: { ceiling: "read" } });
    expect((await some.call("100.64.0.6")).status).toBe(403);
    expect(await some.call("100.64.0.7")).toEqual({ status: 200, body: { ceiling: "read" } });
    // Several matching tags: the highest ceiling.
    const both = gateWith({ "100.64.0.8": tagged(["tag:ci", "tag:deploy"]) }, { "tag:ci": "read", "tag:deploy": "write" });
    expect(await both.call("100.64.0.8")).toEqual({ status: 200, body: { ceiling: "write" } });
  });

  test("a tagged host has no owner: nobody gets in without allowedLogins, and with them only those listed", async () => {
    const peers = { "100.64.0.9": user(OWNER), "100.64.0.2": user("friend@example.com"), "100.64.0.5": tagged(["tag:monitor"]) };
    const bare = gateWith(peers, undefined, self(["tag:server"]));
    expect(await bare.call("100.64.0.9")).toEqual({ status: 403, body: { error: "this node has no owner login; allow callers with allowedLogins in the host config" } });
    expect(bare.whois).toEqual([]);
    const server = gateWith(peers, { "friend@example.com": "write", "tag:monitor": "read" }, self(["tag:server"]));
    expect((await server.call("100.64.0.9")).status).toBe(403); // the login that tagged it is not its owner
    expect(await server.call("100.64.0.2")).toEqual({ status: 200, body: { ceiling: "write" } });
    expect(await server.call("100.64.0.5")).toEqual({ status: 200, body: { ceiling: "read" } });
  });

  test("owner-only routes ignore allowedLogins; the cache keeps each peer's own ceiling", async () => {
    const g = gateWith({ "100.64.0.9": user(OWNER), "100.64.0.2": user("friend@example.com"), "100.64.0.5": tagged(["tag:ci"]) },
      { "friend@example.com": "write", "tag:ci": "write" }, self(), { operatorLogin: OWNER, operatorPaths: new Set(["/secret"]) });
    expect((await g.call("100.64.0.2", "/secret")).status).toBe(403);
    expect((await g.call("100.64.0.5", "/secret")).status).toBe(403);
    expect((await g.call("100.64.0.9", "/secret")).status).toBe(200);
    const r = gateWith({ "100.64.0.2": user("friend@example.com") }, { "friend@example.com": "read" });
    await r.call("100.64.0.2");
    expect(await r.call("100.64.0.2")).toEqual({ status: 200, body: { ceiling: "read" } });
    expect(r.whois).toHaveLength(1);
  });
});

const pluginSource = `
  import { defineModule } from "@hx-exec/sdk";
  let n = 0;
  export const procedures = defineModule("counter", [
    { action: "get", summary: "Read", method: "GET", path: "/counter", hx: { readOnly: true, scope: "read" }, response: { type: "object" }, handler: async () => ({ n }) },
    { action: "bump", summary: "Bump", method: "POST", path: "/counter", hx: { readOnly: false, scope: "write" }, response: { type: "object" }, handler: async () => ({ n: ++n }) },
  ]);
`;

describe("calls from this machine itself", () => {
  // whois answers the node's own address with the node's own owner, whichever local account connected.
  const HOST_UID = 990;
  const local = (uid: number | undefined) => {
    const uids: number[] = [];
    const g = gateWith({ "100.64.0.1": user(OWNER), "100.64.0.2": user(OWNER) }, undefined, self(), {
      hostUid: HOST_UID, fresh: url => url.pathname === "/secrets/get",
      peerUid: async (_ip, port) => (uids.push(port), uid),
    });
    return { ...g, uids };
  };

  test("another local UID on the node's own address: refused on fresh routes, read-only elsewhere", async () => {
    const g = local(1000);
    const fresh = await g.call("100.64.0.1", "/secrets/get");
    expect(fresh.status).toBe(403);
    expect(fresh.body.error).toContain("local account 1000");
    expect((await g.call("100.64.0.1")).body).toEqual({ ceiling: "read" });
  });

  test("an unknown local account is not trusted", async () => {
    const g = local(undefined);
    expect((await g.call("100.64.0.1", "/secrets/get")).status).toBe(403);
    expect((await g.call("100.64.0.1")).body).toEqual({ ceiling: "read" });
  });

  test("the host's own UID and root keep the owner's access", async () => {
    for (const uid of [HOST_UID, 0]) {
      const g = local(uid);
      expect((await g.call("100.64.0.1", "/secrets/get")).status).toBe(200);
      expect((await g.call("100.64.0.1")).body).toEqual({ ceiling: "write" });
    }
  });

  test("the config's operator account keeps the owner's access on a host that runs as root", async () => {
    const g = gateWith({ "100.64.0.1": user(OWNER) }, undefined, self(), {
      hostUid: 0, operatorUid: 1000, fresh: url => url.pathname === "/secrets/get", peerUid: async () => 1000,
    });
    expect((await g.call("100.64.0.1", "/secrets/get")).status).toBe(200);
    expect((await g.call("100.64.0.1")).body).toEqual({ ceiling: "write" });
    const other = gateWith({ "100.64.0.1": user(OWNER) }, undefined, self(), { hostUid: 0, operatorUid: 1000, peerUid: async () => 1001 });
    expect((await other.call("100.64.0.1")).body).toEqual({ ceiling: "read" });
  });

  test("never cached: a trusted call does not admit the next local account", async () => {
    let uid = HOST_UID;
    const g = gateWith({ "100.64.0.1": user(OWNER) }, undefined, self(), { hostUid: HOST_UID, peerUid: async () => uid });
    expect((await g.call("100.64.0.1")).body).toEqual({ ceiling: "write" });
    uid = 1000;
    expect((await g.call("100.64.0.1")).body).toEqual({ ceiling: "read" });
  });

  test("without a peerUid lookup, self-origin calls are read-only; other peers are not asked", async () => {
    const g = gateWith({ "100.64.0.1": user(OWNER), "100.64.0.2": user(OWNER) });
    expect((await g.call("100.64.0.1")).body).toEqual({ ceiling: "read" });
    const asked = local(1000);
    expect((await asked.call("100.64.0.2")).body).toEqual({ ceiling: "write" });
    expect(asked.uids).toEqual([]);
  });

  test("/proc/net/tcp{,6}: the UID of the ESTABLISHED socket with that local end", () => {
    const head = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
    // 100.64.0.1:51234 -> 100.64.0.1:7710 (client, uid 1000) and its accepted twin (uid 0); one LISTEN row.
    const v4 = [head,
      "   0: 01004064:1E1E 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1 1",
      "   1: 01004064:C822 01004064:1E1E 01 00000000:00000000 00:00000000 00000000  1000        0 2 1",
      "   2: 01004064:1E1E 01004064:C822 01 00000000:00000000 00:00000000 00000000     0        0 3 1"].join("\n");
    const v6 = [head,
      "   0: 00007AFD000000000000000001000000:C823 00007AFD000000000000000001000000:1E1E 01 00000000:00000000 00:00000000 00000000   501        0 4 1"].join("\n");
    expect(uidFromProcNet([v4, v6], "100.64.0.1", 51234, true)).toBe(1000);
    expect(uidFromProcNet([v4, v6], "100.64.0.1", 7710, true)).toBe(0);
    expect(uidFromProcNet([v4, v6], "fd7a::1", 51235, true)).toBe(501);
    expect(uidFromProcNet([v4, v6], "100.64.0.1", 1, true)).toBeUndefined();
    expect(uidFromProcNet([v4], "not an ip", 51234, true)).toBeUndefined();
  });

  test("lsof -F pun: the UID of the process whose socket has that local end", () => {
    const out = ["p100", "u501", "f7", "n100.64.0.1:51234->100.64.0.1:7710", "p200", "u0", "f9", "n100.64.0.1:7710->100.64.0.1:51234", ""].join("\n");
    expect(uidFromLsof(out, "100.64.0.1", 51234)).toBe(501);
    expect(uidFromLsof(out, "100.64.0.1", 7710)).toBe(0);
    expect(uidFromLsof(out, "100.64.0.1", 1)).toBeUndefined();
  });

  test.skipIf(process.platform !== "linux")("a real loopback connection is owned by this process's UID", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request, srv) => {
      const peer = srv.requestIP(request)!;
      return Response.json({ uid: await procPeerUid()(peer.address, peer.port) ?? null });
    } });
    try {
      expect(await (await fetch(`http://127.0.0.1:${server.port}/`)).json()).toEqual({ uid: process.getuid!() });
    } finally { server.stop(true); }
  });
});

describe("read ceiling end to end on the public host", () => {
  test("a read-only caller reads but is refused writes before the handler runs; a write caller and the owner write", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "counter.ts"), pluginSource);
    writeFileSync(join(dir, "host.json"), JSON.stringify({ schemaVersion: 2, modules: ["./counter.ts"],
      allowedLogins: { "friend@example.com": "read", "tag:ci": "read", "helper@example.com": "write" } }));
    const peers: Record<string, Whois> = { "100.64.0.9": user(OWNER), "100.64.0.2": user("friend@example.com"), "100.64.0.5": tagged(["tag:ci"]), "100.64.0.3": user("helper@example.com") };
    const listening = Promise.withResolvers<HostFetch>();
    const io: HostIO = {
      now: () => 1, log: () => {},
      localapi: { status: async () => self(), whois: async addr => ({ status: 200, body: peers[addr.replace(/:\d+$/, "")]! }) },
      serve: ({ port, fetch }) => (listening.resolve(fetch), { port, stop: () => {} }),
      sleep: (_, signal) => new Promise(done => signal.aborted ? done() : signal.addEventListener("abort", () => done(), { once: true })),
    };
    const kit = kitFor();
    const stop = new AbortController();
    const done = publicHostCommand({ ...kit.deps, env: {}, signal: stop.signal, out: () => {} }, { config: join(dir, "host.json"), check: false }, io);
    try {
      const handler = await listening.promise;
      const call = async (ip: string, method: string) => {
        const res = await handler(new Request("http://100.64.0.1:7710/counter", { method, headers: { host: "100.64.0.1:7710" } }), { requestIP: () => ({ address: ip, port: 1 }) });
        return { status: res.status, body: await res.json() };
      };
      expect(await call("100.64.0.2", "GET")).toEqual({ status: 200, body: { n: 0 } });
      expect(await call("100.64.0.2", "POST")).toEqual({ status: 403, body: { error: "counter.bump changes this machine; your access to this host is read-only" } });
      expect(await call("100.64.0.5", "POST")).toMatchObject({ status: 403 });
      expect(await call("100.64.0.9", "GET")).toEqual({ status: 200, body: { n: 0 } }); // no refused write ran
      expect(await call("100.64.0.3", "POST")).toEqual({ status: 200, body: { n: 1 } });
      expect(await call("100.64.0.9", "POST")).toEqual({ status: 200, body: { n: 2 } });
    } finally {
      stop.abort();
      await done;
    }
  });

  test("the well-known documents stay readable under a read ceiling", async () => {
    const app = createCoreApp({ node: "lab", version: "t", procedures: [], onError: () => {} });
    expect((await app(new Request("http://x/.well-known/hx"), "100.64.0.2", "read")).status).toBe(200);
  });
});

describe("host config schema versions", () => {
  const write = (body: unknown) => { const file = join(tempDir(), "host.json"); writeFileSync(file, JSON.stringify(body)); return file; };

  test("a 0.1 config (no schemaVersion) loads unchanged: same plugins and procedures, same check output, file untouched", async () => {
    const file = write({ plugins: ["disk"], settings: {} });
    const before = readFileSync(file, "utf8");
    const loaded = await loadHostConfig(file, []);
    expect(loaded.schemaVersion).toBe(1);
    expect(loaded.allowedLogins).toEqual({});
    expect(loaded.plugins).toEqual(["disk"]);
    const v2 = await loadHostConfig(write({ schemaVersion: 2, plugins: ["disk"] }), []);
    expect(loaded.procedures.map(p => `${p.method} ${p.path}`)).toEqual(v2.procedures.map(p => `${p.method} ${p.path}`));
    const kit = kitFor();
    expect(await publicHostCommand(kit.deps, { config: file, check: true })).toBe(0);
    expect(kit.out()).toBe("Host config OK (plugins: disk; 0 local procedures)\n");
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  test("migration: 1 -> current, explicit 1 accepted, unknown keys and malformed values refused", () => {
    expect(migrateHostConfig({ plugins: ["disk"] })).toEqual({ from: 1, config: { schemaVersion: HOST_CONFIG_SCHEMA, plugins: ["disk"], modules: [], settings: {}, allowedLogins: {} } });
    expect(migrateHostConfig({ schemaVersion: 1, modules: ["./m.ts"] }).config.modules).toEqual(["./m.ts"]);
    expect(migrateHostConfig({ schemaVersion: 2 })).toEqual({ from: 2, config: { schemaVersion: 3, plugins: [], modules: [], settings: {}, allowedLogins: {} } });
    expect(migrateHostConfig({ schemaVersion: 3, operator: { user: "alice", home: "/home/alice" } }))
      .toEqual({ from: 3, config: { schemaVersion: 3, plugins: [], modules: [], settings: {}, allowedLogins: {}, operator: { user: "alice", home: "/home/alice" } } });
    expect(() => migrateHostConfig({ schemaVersion: 2, operator: { user: "alice", home: "/home/alice" } })).toThrow(`operator needs "schemaVersion": 3`);
    for (const [value, message] of [
      ["alice", "operator: expected"], [{ user: "alice" }, "operator.home"], [{ user: "alice", home: "/home/alice", uid: 1 }, "operator: expected"],
      [{ user: "root", home: "/root" }, "other than root"], [{ user: "Al ice", home: "/x" }, "operator.user"], [{ user: "alice", home: "home/alice" }, "operator.home"],
      [{ user: "alice", home: "/home/../root" }, "operator.home"],
    ] as const) expect(() => migrateHostConfig({ schemaVersion: 3, operator: value })).toThrow(message);
    expect(() => migrateHostConfig({})).toThrow("expected");
    expect(() => migrateHostConfig({ plugins: [], extra: 1 })).toThrow("expected");
    expect(() => migrateHostConfig({ schemaVersion: 2, extra: 1 })).toThrow("expected");
    expect(() => migrateHostConfig({ schemaVersion: 1, allowedLogins: {} })).toThrow(`allowedLogins needs "schemaVersion": 2`);
    expect(() => migrateHostConfig({ schemaVersion: 2.5 })).toThrow("whole number");
    expect(() => migrateHostConfig({ schemaVersion: 0 })).toThrow("whole number");
  });

  test("a newer schema is refused, and so is allowedLogins in a file without a version", async () => {
    await expect(loadHostConfig(write({ schemaVersion: 4, plugins: ["disk"] }), [])).rejects.toThrow("schemaVersion 4 is newer than this hx understands (up to 3); update hx");
    await expect(loadHostConfig(write({ plugins: ["disk"], allowedLogins: { "a@b.c": "read" } }), [])).rejects.toThrow(`allowedLogins needs "schemaVersion": 2`);
  });

  test("allowedLogins entries: logins or tags, read or write, no duplicates; the check lists them", async () => {
    for (const [allowedLogins, message] of [
      [["a@b.c"], "expected {"], [{ "not-a-login": "read" }, "neither a login"], [{ "tag:": "read" }, "neither a login"],
      [{ "a@b.c": "admin" }, `"a@b.c" must be "read" or "write"`], [{ "a@b.c": "read", "A@B.C": "write" }, "listed twice"],
    ] as const) {
      await expect(loadHostConfig(write({ schemaVersion: 2, allowedLogins }), [])).rejects.toThrow(message);
    }
    const kit = kitFor();
    const file = write({ schemaVersion: 2, plugins: ["disk"], allowedLogins: { "friend@example.com": "read", "tag:ci": "write" } });
    expect(await publicHostCommand(kit.deps, { config: file, check: true })).toBe(0);
    expect(kit.out()).toBe("Host config OK (plugins: disk; 0 local procedures; allowed: friend@example.com (read), tag:ci (write))\n");
  });
});

describe("hx host install / uninstall / status", () => {
  const BIN = "/usr/local/bin/hx";

  /**
   * A fake root shell and systemd: files, users, enabled units and running units. `reboot()` stops everything
   * and starts what multi-user.target wants, which is what a real boot does with an enabled unit.
   */
  function machine(o: { socket?: number; users?: string[]; unit?: string; probe?: number } = {}) {
    const files = new Map<string, string>(o.unit === undefined ? [] : [[UNIT_PATH, o.unit]]);
    const users = new Map((o.users ?? []).map(name => [name, "someone"]));
    const wants = new Set<string>();
    const active = new Set<string>();
    const runs: string[][] = [];
    const wantedBy = (text: string | undefined) => /\n\[Install\]\n(?:.*\n)*?WantedBy=multi-user\.target\n/.test(text ?? "");
    const exec = (argv: string[]) => {
      runs.push(argv);
      const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
      const [cmd, a, b, c] = argv;
      if (cmd === "getent" && a === "passwd") return users.has(b!) ? ok(`${b}:x:990:990:${users.get(b!)}:/var/lib/hx:/usr/sbin/nologin\n`) : { code: 2, stdout: "", stderr: "" };
      if (cmd === "useradd") return (users.set(argv.at(-1)!, argv[argv.indexOf("--comment") + 1]!), ok());
      if (cmd === "userdel") return (users.delete(a!), ok());
      if (cmd === "runuser") return { code: o.probe ?? 0, stdout: "", stderr: o.probe ? "permission denied" : "" };
      if (cmd === "sh" && a === "-c") {
        const m = /^printf %s '([\s\S]*)' > '?([^' ]+)\.new'? && mv/.exec(b!);
        if (!m) throw new Error(`unexpected shell: ${b}`);
        return (files.set(m[2]!, m[1]!.replace(/'\\''/g, "'")), ok());
      }
      if (cmd === "rm") return (files.delete(argv.at(-1)!), ok());
      if (cmd === "systemctl") {
        const unit = argv.at(-1)!.replace(/\.service$/, "");
        if (a === "daemon-reload") return ok();
        if (a === "enable") { if (!wantedBy(files.get(UNIT_PATH))) return { code: 1, stdout: "", stderr: "no [Install]" }; wants.add(unit); if (b === "--now") active.add(unit); return ok(); }
        if (a === "restart") return (active.add(unit), ok());
        if (a === "disable" && b === "--now") return (wants.delete(c!.replace(/\.service$/, "")), active.delete(c!.replace(/\.service$/, "")), ok());
        if (a === "is-enabled") return files.has(UNIT_PATH) ? (wants.has(unit) ? ok("enabled\n") : { code: 1, stdout: "disabled\n", stderr: "" }) : { code: 1, stdout: "", stderr: "" };
        if (a === "is-active") return active.has(unit) ? ok("active\n") : { code: 3, stdout: "inactive\n", stderr: "" };
      }
      throw new Error(`unexpected command: ${argv.join(" ")}`);
    };
    const io: ServiceIO = { readUnit: async (path = UNIT_PATH) => files.get(path), socketMode: async () => o.socket };
    const reboot = () => { active.clear(); for (const unit of wants) if (wantedBy(files.get(`/etc/systemd/system/${unit}.service`))) active.add(unit); };
    return { files, users, wants, active, runs, exec, io, reboot };
  }

  function run(m: ReturnType<typeof machine>, args: string[], over: Partial<Deps> = {}) {
    const kit = kitFor({ isRoot: true, execPath: BIN, exec: m.exec });
    const checked: (string | undefined)[] = [];
    const done = hostService({ ...kit.deps, ...over }, serviceOptions(args), async config => void checked.push(config), m.io);
    return { kit, checked, done };
  }

  test("reboot survival: install enables a unit multi-user.target wants, starts it, and it is running again after a reboot", async () => {
    const m = machine({ socket: 0o666 });
    const { kit, done } = run(m, ["install", "--config", "/etc/hx/host.json"]);
    expect(await done).toBe(0);
    const unit = m.files.get(UNIT_PATH)!;
    expect(unit).toContain("\n[Install]\nWantedBy=multi-user.target\n");
    expect(unit).toContain("\nRestart=on-failure\n");
    expect(unit).toContain("\nAfter=network-online.target tailscaled.service\n");
    expect(unit).toContain(`\nExecStart=${BIN} host --config /etc/hx/host.json\n`);
    expect(m.wants.has("hx-host")).toBe(true);
    m.reboot();
    expect(m.active.has("hx-host")).toBe(true);
    expect(kit.out()).toContain("hx-host enabled, active");
  });

  test("a dedicated hx user when the tailscaled socket is open to all users: created, proven able to read the config, sandboxed", async () => {
    const m = machine({ socket: 0o666 });
    const { kit, checked, done } = run(m, ["install", "--config", "/etc/hx/host.json"]);
    expect(await done).toBe(0);
    expect(checked).toEqual(["/etc/hx/host.json"]);
    expect(m.users.has("hx")).toBe(true);
    expect(m.runs.map(r => r[0])).toEqual(["getent", "useradd", "runuser", "sh", "systemctl", "systemctl", "systemctl", "systemctl", "systemctl"]);
    expect(m.runs.find(r => r[0] === "runuser")).toEqual(["runuser", "-u", "hx", "--", "env", "HOME=/var/lib/hx", "XDG_STATE_HOME=/var/lib", "XDG_CONFIG_HOME=/etc", BIN, "host", "--config", "/etc/hx/host.json", "--check-config"]);
    const unit = m.files.get(UNIT_PATH)!;
    for (const line of ["User=hx", "Environment=HOME=/var/lib/hx XDG_STATE_HOME=/var/lib XDG_CONFIG_HOME=/etc", "StateDirectory=hx", "ProtectSystem=strict", "NoNewPrivileges=yes"]) expect(unit).toContain(`${line}\n`);
    expect(m.users.get("hx")).toBe(USER_COMMENT);
    expect(parseUnit(unit)).toEqual({ ours: true, user: "hx", exec: `${BIN} host --config /etc/hx/host.json` });
  });

  test("root when the socket is closed to other users; an existing unit from elsewhere is never replaced", async () => {
    const closed = machine({ socket: 0o600 });
    const { kit, done } = run(closed, ["install"]);
    expect(await done).toBe(0);
    expect(closed.users.size).toBe(0);
    expect(parseUnit(closed.files.get(UNIT_PATH)!).user).toBe("root");
    expect(closed.files.get(UNIT_PATH)).toContain(`ExecStart=${BIN} host\n`);
    expect(kit.out()).toContain("The host will run as root");
    await expect(run(machine({ socket: 0o600 }), ["install", "--user", "svc"]).done).rejects.toThrow("only root can check callers");

    const fleet = machine({ socket: 0o666, unit: "[Unit]\nDescription=fleet\n" });
    await expect(run(fleet, ["install"]).done).rejects.toThrow("was not written by hx host install");
    await expect(run(fleet, ["uninstall"]).done).rejects.toThrow("not removing it");
    expect(fleet.files.get(UNIT_PATH)).toBe("[Unit]\nDescription=fleet\n");
  });

  test("if the hx user cannot read the files, nothing is installed and the new user is removed", async () => {
    const m = machine({ socket: 0o666, probe: 1 });
    await expect(run(m, ["install", "--config", "/home/me/host.json"]).done).rejects.toThrow("hx cannot run this hx or read its config and plugin files");
    expect(m.files.has(UNIT_PATH)).toBe(false);
    expect(m.users.has("hx")).toBe(false);
  });

  test("install and uninstall need root unless --dry-run; --dry-run changes nothing", async () => {
    const m = machine({ socket: 0o666 });
    await expect(run(m, ["install"], { isRoot: false }).done).rejects.toThrow("run it as root (sudo), or add --dry-run");
    const { kit, done } = run(m, ["install", "--dry-run"], { isRoot: false });
    expect(await done).toBe(0);
    expect(kit.out()).toContain("Would install hx-host");
    expect(kit.out()).toContain("hx (create account)");
    expect(m.runs.map(r => r[0])).toEqual(["getent"]);
    expect(m.files.size).toBe(0);
  });

  test("uninstall disables and removes the unit, keeps state and user unless --purge; after a reboot nothing runs", async () => {
    const m = machine({ socket: 0o666 });
    await run(m, ["install"]).done;
    const kept = run(m, ["uninstall"]);
    expect(await kept.done).toBe(0);
    expect(kept.kit.out()).toContain("Keep host data and any account hx created (--purge removes them)");
    expect(m.files.has(UNIT_PATH)).toBe(false);
    m.reboot();
    expect(m.active.size).toBe(0);
    expect(m.users.has("hx")).toBe(true);
    // Reinstall reuses the user, which still says install created it; --purge removes it.
    await run(m, ["install"]).done;
    expect(m.runs.filter(r => r[0] === "useradd")).toHaveLength(1);
    await run(m, ["uninstall", "--purge"]).done;
    expect(m.users.has("hx")).toBe(false);
    expect(m.runs).toContainEqual(["rm", "-rf", "/var/lib/hx"]);
    expect(m.runs).toContainEqual(["userdel", "hx"]);
    const again = run(m, ["uninstall"]);
    expect(await again.done).toBe(0);
    expect(again.kit.out()).toBe("hx-host is not installed\n");
  });

  test("an existing --user is used and never removed by --purge", async () => {
    const m = machine({ socket: 0o666, users: ["svc"] });
    await run(m, ["install", "--user", "svc"]).done;
    expect(parseUnit(m.files.get(UNIT_PATH)!)).toEqual({ ours: true, user: "svc", exec: `${BIN} host` });
    await run(m, ["uninstall", "--purge"]).done;
    expect(m.users.has("svc")).toBe(true);
    await expect(run(machine({ socket: 0o666 }), ["install", "--user", "nobody2"]).done).rejects.toThrow("--user nobody2: no such user");
  });

  test("status reports the unit, its user and state; 0 only when enabled and active", async () => {
    const m = machine({ socket: 0o666 });
    const before = run(m, ["status", "--json"], { isRoot: false });
    expect(await before.done).toBe(3);
    expect(JSON.parse(before.kit.out())).toEqual({ installed: false });
    await run(m, ["install"]).done;
    const after = run(m, ["status", "--json"], { isRoot: false });
    expect(await after.done).toBe(0);
    expect(JSON.parse(after.kit.out())).toEqual({ installed: true, managed: true, user: "hx", exec: `${BIN} host`, enabled: "enabled", active: "active", autoUpdate: false });
    m.active.clear();
    const stopped = run(m, ["status"], { isRoot: false });
    expect(await stopped.done).toBe(3);
    expect(stopped.kit.out()).toContain("  active   inactive\n");
  });

  test("--auto-update adds an hourly root timer for signed releases; uninstall removes it", async () => {
    const m = machine({ socket: 0o666 });
    const { kit, done } = run(m, ["install", "--auto-update"]);
    expect(await done).toBe(0);
    expect(m.files.get(UPDATE_SERVICE_PATH)).toContain(`\nType=oneshot\nEnvironment=XDG_CONFIG_HOME=/etc\nExecStart=${BIN} __auto-update --timer\n`);
    expect(m.files.get(UPDATE_SERVICE_PATH)).not.toContain("User=");
    expect(m.files.get(UPDATE_TIMER_PATH)).toContain("\nOnCalendar=hourly\n");
    expect(m.runs).toContainEqual(["systemctl", "enable", "--now", "hx-host-update.timer"]);
    expect(kit.out()).toContain("enable automatic signed updates (hourly)");

    const status = run(m, ["status", "--json"], { isRoot: false });
    await status.done;
    expect(JSON.parse(status.kit.out()).autoUpdate).toBe(true);
    m.active.delete("hx-host-update.timer");
    const stopped = run(m, ["status", "--json"]);
    await stopped.done;
    expect(JSON.parse(stopped.kit.out()).autoUpdate).toBe(false);
    m.active.add("hx-host-update.timer");
    m.wants.delete("hx-host-update.timer");
    const disabled = run(m, ["status"], { isRoot: false });
    await disabled.done;
    expect(disabled.kit.out()).toContain("  updates  manual (hx update)\n");
    m.wants.add("hx-host-update.timer");

    await run(m, ["uninstall"]).done;
    expect([...m.files.keys()]).toEqual([]);
    expect(m.runs).toContainEqual(["systemctl", "disable", "--now", "hx-host-update.timer"]);
  });

  test("Linux and macOS expose identical plans, status, JSON and uninstall results", async () => {
    const m = machine({ socket: 0o666, users: ["me"] });
    const args = ["install", "--user", "me", "--config", "/cfg/my host.json", "--auto-update"];
    const files = new Map<string, string>();
    const mac = async (argv: string[]) => {
      const kit = kitFor({ platform: "darwin", isRoot: false, execPath: BIN, exec: cmd => {
        const [tool, verb, target] = cmd;
        if (tool === "id") return { code: 0, stdout: verb === "-un" ? "me" : "501", stderr: "" };
        if (tool === "launchctl" && verb === "print") {
          const loaded = files.has(target!.split("/").pop()!);
          return { code: loaded ? 0 : 113, stdout: loaded ? "state = running" : "", stderr: "" };
        }
        if (tool === "sh") {
          const text = target!.split("printf %s '")[1]!.split("' > ")[0]!;
          files.set(text.includes("__auto-update") ? "hx-host-update" : "hx-host", text);
        } else if (tool === "rm") files.delete(target!.split("/").pop()!.replace(".plist", ""));
        else if (tool !== "launchctl") throw new Error(cmd.join(" "));
        return { code: 0, stdout: "", stderr: "" };
      } });
      const code = await hostService(kit.deps, serviceOptions(argv), async () => {}, undefined,
        { read: async path => files.get(path.split("/").pop()!.replace(".plist", "")) });
      return [code, kit.out()];
    };
    for (const argv of [["status"], ["status", "--json"], [...args, "--dry-run"], args, ["status"], ["status", "--json"],
      ["uninstall", "--dry-run"], ["uninstall"], ["uninstall"]]) {
      const linux = run(m, argv);
      const result = [await linux.done, linux.kit.out()];
      expect(await mac(argv)).toEqual(result);
      expect(result[1]).not.toMatch(/systemctl|launchctl|\.timer|\.plist/);
    }
  });

  test("uninstall cleans up an orphaned timer and preserves foreign files", async () => {
    const m = machine();
    m.files.set(UPDATE_TIMER_PATH, MARKER);
    m.files.set(UPDATE_SERVICE_PATH, "foreign");
    expect(await run(m, ["uninstall"]).done).toBe(0);
    expect(m.files.has(UPDATE_TIMER_PATH)).toBe(false);
    expect(m.files.get(UPDATE_SERVICE_PATH)).toBe("foreign");
  });

  test("--auto-update is refused for a build that cannot replace itself, before anything is installed", async () => {
    const m = machine({ socket: 0o666 });
    await expect(run(m, ["install", "--auto-update"], { version: "dev" }).done).rejects.toThrow("--auto-update: a development build");
    expect(m.runs).toEqual([]);
    expect(m.files.size).toBe(0);
  });

  test("the bundle runs through its runtime; a bare runtime is refused; odd paths are quoted for systemd", async () => {
    const m = machine({ socket: 0o600 });
    await run(m, ["install"], { execPath: "/opt/hx/bun", bundlePath: "/opt/hx/hx-public.js" }).done;
    expect(parseUnit(m.files.get(UNIT_PATH)!).exec).toBe("/opt/hx/bun /opt/hx/hx-public.js host");
    await expect(run(machine(), ["install"], { execPath: "/usr/bin/bun" }).done).rejects.toThrow("not running from a compiled hx binary");
    expect(systemdWord("/etc/hx/my host.json")).toBe('"/etc/hx/my host.json"');
    expect(systemdWord("/srv/100%/$HOME")).toBe("/srv/100%%/$$HOME");
    expect(() => systemdWord("a\nb")).toThrow("cannot put");
  });

  test("flags are per action", () => {
    expect(serviceOptions(["install", "--config", "/a.json", "--dry-run"])).toEqual({ action: "install", config: "/a.json", autoUpdate: false, dryRun: true });
    for (const args of [["install", "--purge"], ["status", "--dry-run"], ["uninstall", "--config", "/a"], ["restart"], ["install", "--user", "Bad User"]]) {
      expect(() => serviceOptions(args)).toThrow();
    }
  });

  test.skipIf(!Bun.which("systemd-analyze"))("systemd accepts the generated unit", () => {
    const dir = tempDir();
    const file = join(dir, "hx-host.service");
    // An executable that exists on every runner: NixOS has no /bin/true.
    writeFileSync(file, hostUnit({ command: [process.execPath], config: "/etc/hx/host.json" }));
    const result = Bun.spawnSync(["systemd-analyze", "verify", "--man=no", file]);
    expect(result.stderr.toString().split("\n").filter(line => line.includes("hx-host.service:"))).toEqual([]);
  });
});

describe("hx plugin enable/disable keeps the file's schema", () => {
  test("a schema 2 file keeps schemaVersion and allowedLogins; a 0.1 file stays schema 1", async () => {
    const { managePlugin } = await import("../src/plugin-manage.ts");
    const dir = tempDir();
    const v2 = join(dir, "v2.json");
    const v1 = join(dir, "v1.json");
    writeFileSync(v2, JSON.stringify({ schemaVersion: 2, plugins: ["disk"], allowedLogins: { "friend@example.com": "read" } }));
    writeFileSync(v1, JSON.stringify({ plugins: ["disk"] }));
    const kit = kitFor();
    expect(await managePlugin("enable", "specs", kit.deps, { config: v2 })).toBe(0);
    expect(JSON.parse(readFileSync(v2, "utf8"))).toEqual({ schemaVersion: 2, plugins: ["disk", "specs"], allowedLogins: { "friend@example.com": "read" } });
    expect(await managePlugin("enable", "specs", kit.deps, { config: v1 })).toBe(0);
    expect(JSON.parse(readFileSync(v1, "utf8"))).toEqual({ plugins: ["disk", "specs"] });
    const v3 = join(dir, "v3.json");
    writeFileSync(v3, JSON.stringify({ schemaVersion: 3, plugins: [], operator: { user: "alice", home: "/home/alice" } }));
    expect(await managePlugin("enable", "specs", kit.deps, { config: v3 })).toBe(0);
    expect(JSON.parse(readFileSync(v3, "utf8"))).toEqual({ schemaVersion: 3, plugins: ["specs"], operator: { user: "alice", home: "/home/alice" } });
    writeFileSync(v1, JSON.stringify({ schemaVersion: 4, plugins: [] }));
    await expect(managePlugin("enable", "specs", kit.deps, { config: v1 })).rejects.toThrow("newer than this hx understands");
  });
});

describe("host config listen", () => {
  const write = (body: unknown) => { const file = join(tempDir(), "host.json"); writeFileSync(file, JSON.stringify(body)); return file; };

  test("an IP literal at schema 3; the check names it", async () => {
    const kit = kitFor();
    const file = write({ schemaVersion: 3, plugins: ["disk"], listen: "0.0.0.0" });
    expect(await publicHostCommand(kit.deps, { config: file, check: true })).toBe(0);
    expect(kit.out()).toBe("Host config OK (plugins: disk; 0 local procedures; listen: 0.0.0.0)\n");
    for (const listen of ["localhost", "0.0.0.0:7710", "", 1]) {
      await expect(loadHostConfig(write({ schemaVersion: 3, listen }), [])).rejects.toThrow("listen: expected an IP address");
    }
    await expect(loadHostConfig(write({ schemaVersion: 2, listen: "::" }), [])).rejects.toThrow(`listen needs "schemaVersion": 3`);
  });

  test("binds that address across a tailnet address change; guard, log and whois stay on the Tailscale identity", async () => {
    const stop = new AbortController();
    const kit = kitFor();
    let ip = "100.64.0.1";
    const events: string[] = [];
    const log: string[] = [];
    let handler: HostFetch | undefined;
    let sleeps = 0;
    const io: HostIO = {
      now: () => 0, log: line => log.push(line),
      localapi: {
        status: async () => ({ ...self(), Self: { ...self().Self!, TailscaleIPs: [ip] } }),
        whois: async () => ({ status: 200, body: user("stranger@example.com") }),
      },
      serve: ({ hostname, fetch }) => { events.push(`start ${hostname}`); handler = fetch; return { port: 7710, stop: () => events.push("stop") }; },
      sleep: async () => { if (++sleeps === 1) ip = "100.64.0.2"; else stop.abort(); },
    };
    const config = write({ schemaVersion: 3, plugins: ["disk"], listen: "0.0.0.0" });
    await publicHostCommand({ ...kit.deps, platform: "linux", env: {}, signal: stop.signal }, { config, check: false }, io);
    expect(events).toEqual(["start 0.0.0.0", "stop", "start 0.0.0.0", "stop"]);
    expect(log.join("\n")).toContain("listening on 0.0.0.0:7710 (tailnet 100.64.0.2)");
    const call = async (host: string) => (await handler!(new Request("http://x/.well-known/hx", { headers: { host } }), { requestIP: () => ({ address: "100.64.0.7", port: 1 }) })).status;
    expect(await call("0.0.0.0:7710")).toBe(421);
    expect(await call("100.64.0.2:7710")).toBe(403);
  });
});

describe("plugin-limited allowedLogins", () => {
  const limit = (ceiling: "read" | "write", ...plugins: string[]) => ({ ceiling, plugins });

  test("config: both forms load; bad objects are refused, never widened", () => {
    const allowedLogins = { "tag:deploy": limit("write", "deploy"), "alice@example.com": "read" as const };
    expect(migrateHostConfig({ schemaVersion: 3, allowedLogins }).config.allowedLogins).toEqual(allowedLogins);
    for (const bad of [{ ceiling: "write" }, limit("write"), { plugins: ["deploy"] }, limit("write", "De-ploy"), limit("write", "deploy", "deploy"),
      { ceiling: "write", plugins: "deploy" }, { ...limit("write", "deploy"), plugin: ["svc"] }, { ceiling: "admin", plugins: ["deploy"] }]) {
      expect(() => migrateHostConfig({ schemaVersion: 3, allowedLogins: { "tag:deploy": bad } })).toThrow(`"tag:deploy" must be {"ceiling"`);
    }
    expect(() => migrateHostConfig({ schemaVersion: 2, allowedLogins })).toThrow(`needs "schemaVersion": 3`);
  });

  test("end to end: only the listed plugins, within the ceiling; whole-host entries are unchanged", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "plugins.ts"), `
      import { defineModule } from "@hx-exec/sdk";
      const make = (name) => defineModule(name, [
        { action: "show", summary: "Show", method: "GET", path: "/" + name, hx: { readOnly: true, scope: "read" }, response: { type: "object" }, handler: async () => ({}) },
        { action: "run", summary: "Run", method: "POST", path: "/" + name, hx: { readOnly: false, scope: "write" }, response: { type: "object" }, handler: async () => ({}) },
      ]);
      export const procedures = [...make("deploy"), ...make("svc")];
      export const routes = [{ prefix: "/raw", handler: () => new Response("raw") }];
    `);
    writeFileSync(join(dir, "host.json"), JSON.stringify({ schemaVersion: 3, modules: ["./plugins.ts"], allowedLogins: {
      "tag:deploy": limit("write", "deploy"), "tag:watch": limit("read", "svc"), "tag:monitor": "read", "friend@example.com": limit("read", "deploy") } }));
    const peers: Record<string, Whois> = { "100.64.0.9": user(OWNER), "100.64.0.2": user("friend@example.com"), "100.64.0.5": tagged(["tag:deploy"]),
      "100.64.0.6": tagged(["tag:deploy", "tag:watch"]), "100.64.0.7": tagged(["tag:deploy", "tag:monitor"]) };
    const listening = Promise.withResolvers<HostFetch>();
    const io: HostIO = {
      now: () => 1, log: () => {},
      localapi: { status: async () => self(), whois: async addr => ({ status: 200, body: peers[addr.replace(/:\d+$/, "")]! }) },
      serve: ({ port, fetch }) => (listening.resolve(fetch), { port, stop: () => {} }),
      sleep: (_, signal) => new Promise(done => signal.aborted ? done() : signal.addEventListener("abort", () => done(), { once: true })),
    };
    const stop = new AbortController();
    const done = publicHostCommand({ ...kitFor().deps, env: {}, signal: stop.signal, out: () => {} }, { config: join(dir, "host.json"), check: false }, io);
    try {
      const handler = await listening.promise;
      const call = (ip: string, path: string, method = "GET") =>
        handler(new Request(`http://100.64.0.1:7710${path}`, { method, headers: { host: "100.64.0.1:7710" } }), { requestIP: () => ({ address: ip, port: 1 }) });
      const status = async (ip: string, path: string, method = "GET") => (await call(ip, path, method)).status;
      const listed = async (ip: string) => {
        const doc = await (await call(ip, "/.well-known/hx/openapi.json")).json() as { paths: Record<string, object> };
        return Object.entries(doc.paths).flatMap(([path, item]) => Object.keys(item).map(method => `${method} ${path}`));
      };
      // Twice: the second round is answered from the gate's cache.
      for (let round = 0; round < 2; round++) {
        expect(await status("100.64.0.5", "/deploy")).toBe(200);
        expect(await status("100.64.0.5", "/deploy", "POST")).toBe(200);
        for (const path of ["/svc", "/raw", "/raw/x", "/mcp", "/nothing"]) expect(await status("100.64.0.5", path)).toBe(403);
      }
      expect(await status("100.64.0.2", "/deploy")).toBe(200);
      expect(await status("100.64.0.2", "/deploy", "POST")).toBe(403);
      expect(await listed("100.64.0.5")).toEqual(["get /deploy", "post /deploy"]);
      expect(await listed("100.64.0.2")).toEqual(["get /deploy"]);
      const wellKnown = await (await call("100.64.0.5", "/.well-known/hx")).json() as { modules: { name: string }[] };
      expect(wellKnown.modules.map(m => m.name)).toEqual(["deploy"]);
      // Two limited tags add up per plugin; write on one plugin does not reach the other.
      expect(await status("100.64.0.6", "/deploy", "POST")).toBe(200);
      expect(await status("100.64.0.6", "/svc")).toBe(200);
      expect(await status("100.64.0.6", "/svc", "POST")).toBe(403);
      // A whole-host entry applies alone.
      expect(await status("100.64.0.7", "/svc")).toBe(200);
      expect(await status("100.64.0.7", "/deploy", "POST")).toBe(403);
      expect(await listed("100.64.0.7")).toHaveLength(4);
      expect(await status("100.64.0.9", "/svc", "POST")).toBe(200);
      expect(await status("100.64.0.9", "/raw")).toBe(200);
    } finally {
      stop.abort();
      await done;
    }
  });
});
