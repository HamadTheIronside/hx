// Short forms, the health rollup, specs --diff and the audit plugin in the public client, against in-process hosts
// that serve the official plugins' own contracts with stubbed handlers.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import type { Procedure } from "@hx-exec/sdk";
import { auditList, auditPlugin, procedures as audit, sinceTime } from "../plugins/audit/index.ts";
import { realAuditDeps } from "../plugins/audit/io.ts";
import { procedures as disk } from "../plugins/disk/index.ts";
import { procedures as health } from "../plugins/health/index.ts";
import { procedures as logs } from "../plugins/logs/index.ts";
import { procedures as specs } from "../plugins/specs/index.ts";
import type { Specs } from "../plugins/specs/wire.ts";
import { procedures as svc } from "../plugins/svc/index.ts";
import { fileAuditSink } from "../src/host/audit-sink.ts";
import { createCoreApp } from "../src/host/core.ts";
import { createGate } from "../src/host/gate.ts";
import { officialPlugins, readOnlyPreset } from "../src/host/plugins.ts";
import { publicMain } from "../src/public.ts";
import { snapshotFile } from "../src/public/specs-diff.ts";
import { addressed, makeKit, tsStatus, type Kit } from "./helpers.ts";

const NODES = { "100.64.0.1": "lab", "100.64.0.2": "shed" } as const;
type Node = typeof NODES[keyof typeof NODES];

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((fn) => fn()));

/** The plugin's contract with a stand-in handler. */
const stub = (procedures: Procedure[], handler: (p: Procedure, url: URL) => unknown): Procedure[] =>
  procedures.map((p) => ({ ...p, handler: async ({ url }) => handler(p, url) }));

function fleet(serve: Partial<Record<Node, Procedure[]>>) {
  const hits: string[] = [];
  const offline = new Set<Node>();
  /** Discovery answers, then the plugin request itself fails. */
  const dropped = new Set<Node>();
  const kit: Kit = makeKit({
    status: tsStatus([{ name: "lab", self: true, ip: "100.64.0.1" }, { name: "shed", ip: "100.64.0.2" }]),
    env: { HX_UPDATE_URL: "https://updates.example.test" },
    exec: (argv) => argv[0] === "logger" ? { code: 0, stdout: "", stderr: "" } : undefined,
  });
  cleanups.push(kit.cleanup);
  const apps = Object.fromEntries(Object.entries(NODES).map(([ip, node]) =>
    [ip, createCoreApp({ node, version: "test", procedures: serve[node] ?? [], onError: (e) => { throw e; } })]));
  kit.deps.hostUrl = (peer) => `http://${peer.ips[0]}:7710`;
  kit.deps.fetch = async (url, init) => {
    const { hostname, pathname, search } = new URL(url);
    const node = NODES[hostname as keyof typeof NODES];
    if (offline.has(node)) throw new Error("connection refused");
    if (dropped.has(node) && !pathname.startsWith("/.well-known")) throw new Error("connection reset");
    if (!pathname.startsWith("/.well-known")) hits.push(`${node} ${init?.method ?? "GET"} ${pathname}${search}`);
    return apps[hostname]!(new Request(url, init));
  };
  const run = async (...argv: string[]) => {
    const [out, err] = [kit.out().length, kit.err().length];
    const code = await publicMain(argv, kit.deps);
    return { code, out: kit.out().slice(out), err: kit.err().slice(err) };
  };
  return { kit, hits, offline, dropped, run };
}

test("an enabled plugin without advertised actions never suggests enabling it again", async () => {
  const f = fleet({ lab: [] });
  const fetch = f.kit.deps.fetch;
  f.kit.deps.fetch = async (url, init) => {
    const response = await fetch(url, init);
    if (!url.endsWith("/.well-known/hx")) return response;
    return Response.json({ ...await response.json() as object, plugins: [{ name: "gpu", enabled: true, version: "test", access: "read" }] });
  };
  await expect(f.run("@lab", "gpu", "devices")).rejects.toThrow('lists plugin "gpu" as enabled but advertises no actions');
});

test("logs, svc, disk and audit short forms reach the plugin's own routes", async () => {
  const stubs = [
    ...stub(logs, (p) => p.stream ? new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } }) : []),
    ...stub(svc, (p) => p.action === "list" ? [] : { ok: true }),
    ...stub(disk, () => ({ filesystems: [] })),
    ...stub(audit, () => ({ rows: [], more: false, unreadable: 0 })),
  ];
  const f = fleet({ lab: stubs, shed: stubs });
  const hit = async (...argv: string[]) => {
    f.hits.length = 0;
    expect((await f.run(...argv)).code).toBe(0);
    return f.hits;
  };
  expect(await hit("@shed", "logs", "nginx", "-n", "200", "--since", "1h")).toEqual(["shed GET /logs?unit=nginx&since=1h&lines=200"]);
  expect(await hit("logs", "@shed", "nginx", "-f")).toEqual(["shed GET /logs/follow?unit=nginx"]);
  expect(await hit("@shed", "logs", "read", "--unit", "nginx", "--grep", "-f")).toEqual(["shed GET /logs?unit=nginx&grep=-f"]);
  expect(await hit("@shed", "svc", "status", "nginx")).toEqual(["shed GET /svc/status?unit=nginx"]);
  expect(await hit("svc", "@shed", "restart", "nginx", "--yes")).toEqual(["shed POST /svc/restart"]);
  expect(await hit("@shed", "svc", "list", "ng*")).toEqual(["shed GET /svc?pattern=ng*"]);
  // Without @node, disk and audit answer for this device.
  expect(await hit("disk")).toEqual(["lab GET /disk"]);
  expect(await hit("disk", "--all")).toEqual(["lab GET /disk?all=true"]);
  expect(await hit("audit", "--since", "1h")).toEqual(["lab GET /audit?since=1h"]);
  expect(await hit("@shed", "audit")).toEqual(["shed GET /audit"]);
});

test("a short form keeps the write confirmation and the selector rules", async () => {
  const stubs = [...stub(svc, () => ({ ok: true })), ...stub(audit, () => ({ rows: [], more: false, unreadable: 0 }))];
  const f = fleet({ lab: stubs, shed: stubs });
  await expect(f.run("@shed", "svc", "restart", "nginx")).rejects.toThrow("pass --yes to confirm");
  await expect(f.run("svc", "status", "nginx")).rejects.toThrow("choose @node or @all");
  await expect(f.run("@lab", "svc", "@shed", "status", "nginx")).rejects.toThrow("specify only one node selector");
  await expect(f.run("@all", "audit")).rejects.toThrow("one host only; choose @node");
  expect(f.hits).toEqual([]);
});

const checks = (status: "ok" | "warn" | "fail", detail = "fine") => stub(health, () => ({ status, checkedAt: 1, checks: [{ check: "memory", status, detail }] }));

test("hx health rolls every node's checks into one verdict and exit code", async () => {
  const f = fleet({ lab: checks("ok"), shed: checks("warn", "5% of memory available") });
  const table = await f.run("health");
  expect(table.code).toBe(1);
  expect(table.out).toContain("Health: warn (2 of 2 nodes checked)");
  expect(table.out).toContain("memory: 5% of memory available");
  const json = await f.run("@all", "health", "--json");
  expect(JSON.parse(json.out)).toMatchObject({ status: "warn", nodes: [{ node: "lab", status: "ok", problems: [] }, { node: "shed", status: "warn" }] });
  expect(f.hits.filter((h) => h.endsWith("/health/check")).length).toBe(4);

  expect((await fleet({ lab: checks("ok"), shed: checks("fail") }).run("health")).code).toBe(2);
});

test("a node that served health and no longer answers is unknown; one that never did is only listed", async () => {
  const f = fleet({ lab: checks("ok"), shed: checks("ok") });
  expect((await f.run("health")).code).toBe(0);
  f.offline.add("shed");
  const gone = await f.run("health");
  expect(gone.code).toBe(1);
  expect(gone.out).toMatch(/shed +unknown +no hx host/);

  const only = await fleet({ lab: checks("ok") }).run("health");
  expect(only.code).toBe(0);
  expect(only.out).toContain("(1 of 2 nodes checked)");
  expect(only.out).toMatch(/shed +skipped +no health plugin/);
  const none = await fleet({}).run("health");
  expect(none.code).toBe(1);
  expect(none.out).toContain("Health: warn (0 of 2 nodes checked)");
  expect(none.out).toContain("no node serves health");
  expect(none.out).toContain("fix: on a node: hx plugin enable health");
});

test("hx health takes a subset, and a named node that cannot answer is unknown even if never seen", async () => {
  const f = fleet({ lab: checks("ok"), shed: checks("fail") });
  expect((await f.run("@lab,lab", "health")).out).toContain("(1 of 1 nodes checked)");
  await expect(f.run("@lab,typo", "health")).rejects.toThrow("unknown node @typo");
  f.offline.add("shed");
  const named = await f.run("@lab,shed", "health");
  expect(named.code).toBe(1);
  expect(named.out).toMatch(/shed +unknown +no hx host/);
});

const services = stub(svc, () => ({ ok: true }));
const served = { ok: true, status: 200, data: { ok: true } };

test("a failed read on one @all node keeps the other nodes' results", async () => {
  const f = fleet({ lab: services, shed: services });
  f.dropped.add("shed");
  const json = await f.run("@all", "svc", "status", "nginx", "--json");
  expect(json.code).toBe(1);
  expect(JSON.parse(json.out)).toEqual({ lab: served,
    shed: { ok: false, status: 0, error: expect.stringContaining("connection to @shed dropped") } });
  const text = await f.run("@all", "svc", "status", "nginx");
  expect(text.out).toContain("@lab");
  expect(text.out).toContain("@shed  error: the connection to @shed dropped");
  await expect(f.run("@shed", "svc", "status", "nginx")).rejects.toThrow("connection to @shed dropped");
});

test("@all lists every node, and fails only for one that served the plugin before", async () => {
  const f = fleet({ lab: services, shed: services });
  f.offline.add("shed");
  const unseen = await f.run("@all", "svc", "status", "nginx", "--json");
  expect(unseen.code).toBe(0);
  expect(JSON.parse(unseen.out)).toEqual({ lab: served, shed: { ok: false, status: 0, error: "no hx host", skipped: true } });
  expect(unseen.err).toBe("hx: @shed: no hx host, skipped\n");

  f.offline.delete("shed");
  expect((await f.run("@all", "svc", "status", "nginx")).code).toBe(0);
  f.offline.add("shed");
  const gone = await f.run("@all", "svc", "status", "nginx", "--json");
  expect(gone.code).toBe(1);
  expect(JSON.parse(gone.out)).toEqual({ lab: served, shed: { ok: false, status: 0, error: "no hx host" } });
  const text = await f.run("@all", "svc", "status", "nginx");
  expect(text.out).toContain("@shed  error: no hx host");
  expect(text.err).toBe("");

  f.hits.length = 0;
  expect((await f.run("@all", "svc", "restart", "nginx", "--yes")).code).toBe(1);
  expect(f.hits).toEqual(["lab POST /svc/restart"]);
});

test("@all reports the only serving node when it is down instead of calling the plugin unknown", async () => {
  const f = fleet({ shed: services });
  expect((await f.run("@all", "svc", "status", "nginx")).code).toBe(0);
  f.offline.add("shed");
  const gone = await f.run("@all", "svc", "status", "nginx", "--json");
  expect(gone.code).toBe(1);
  expect(JSON.parse(gone.out)).toEqual({ shed: { ok: false, status: 0, error: "no hx host" } });
});

test("@all streams and specs --diff also fail for a node that served the plugin and is gone", async () => {
  const stubs = [
    ...stub(logs, () => new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } })),
    ...stub(specs, () => inventory(1024)),
  ];
  const f = fleet({ lab: stubs, shed: stubs });
  expect((await f.run("@all", "specs", "--diff")).code).toBe(0);
  expect((await f.run("@all", "logs", "nginx", "-f")).code).toBe(0);
  f.offline.add("shed");
  const followed = await f.run("@all", "logs", "nginx", "-f");
  expect(followed.code).toBe(1);
  expect(followed.err).toContain("hx: @shed: no hx host\n");
  const diff = await f.run("@all", "specs", "--diff", "--json");
  expect(diff.code).toBe(1);
  expect(JSON.parse(diff.out).nodes).toMatchObject([{ node: "lab" }, { node: "shed", error: "no hx host" }]);
});

const inventory = (ram: number, cpu = "A100"): Specs => ({ node: "lab", collectedAt: 1_700_000_000_000 + ram, sections: {
  cpu: { complete: true, notes: [], rows: [{ id: "cpu", kind: "CPU", values: { model: cpu, cores: 8 } }] },
  storage: { complete: true, notes: [], rows: [{ id: "sda", kind: "disk", values: { model: "Disk", sizeBytes: 1024, serial: "SERIAL-1" } }] },
  memory: { complete: true, notes: [], rows: [{ id: "dimm0", kind: "dimm", values: { present: true, sizeBytes: ram } }] },
} });

test("bare specs shows this device's hardware in full, @node that node's, @all everyone's", async () => {
  const f = fleet({ lab: stub(specs, () => inventory(1024)), shed: stub(specs, () => inventory(2048, "B200")) });
  const own = await f.run("specs");
  expect(own.code).toBe(0);
  expect(own.out).toMatch(/^CPU\n  CPU · cpu\n    model: \w+\n    cores: 8/);
  expect((await f.run("@shed", "specs")).out).toContain("model: B200");
  const all = await f.run("@all", "specs");
  expect(all.out).toContain("model: A100");
  expect(all.out).toContain("model: B200");
  expect((await f.run("@lab", "specs", "--help")).out).toContain("collect");
});

test("specs --diff compares with the previous --diff on this device and stores no identifiers", async () => {
  let current = inventory(1024);
  const f = fleet({ lab: stub(specs, () => current) });
  expect((await f.run("specs", "--diff")).out).toContain("No previous snapshot");
  const file = snapshotFile(f.kit.deps, "lab");
  expect(readFileSync(file, "utf8")).not.toContain("SERIAL-1");
  expect((await f.run("@lab", "specs", "--diff")).out).toContain("No hardware changes");

  current = inventory(2048, "B200");
  // Only the section shown moves the baseline: the CPU change is still there afterwards.
  const memory = await f.run("specs", "--diff", "--section", "memory", "--json");
  expect(JSON.parse(memory.out).nodes[0].changes).toEqual([
    { section: "memory", id: "dimm0", kind: "dimm", change: "changed", before: { sizeBytes: 1024 }, after: { sizeBytes: 2048 } }]);
  const rest = await f.run("specs", "collect", "--diff");
  expect(rest.out).toContain("changed: cpu / CPU cpu");
  expect(rest.out).not.toContain("memory /");
  await expect(f.run("specs", "--diff", "--reveal")).rejects.toThrow("usage:");
});

test("specs --diff keeps the old snapshot when the node does not answer with an inventory", async () => {
  let data: unknown = inventory(1024);
  const f = fleet({ lab: stub(specs, () => data) });
  await f.run("specs", "--diff");
  const before = readFileSync(snapshotFile(f.kit.deps, "lab"), "utf8");
  data = { nonsense: true };
  const bad = await f.run("specs", "--diff");
  expect(bad.code).toBe(1);
  expect(bad.out).toContain("invalid hardware inventory response");
  expect(readFileSync(snapshotFile(f.kit.deps, "lab"), "utf8")).toBe(before);
});

const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "hx-audit-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "audit.jsonl");
};

test("audit reads what the host's sink wrote, newest first, filtered, with torn lines counted", async () => {
  const file = scratch();
  expect(await auditList(realAuditDeps({ file }), { limit: 10 })).toEqual({ rows: [], more: false, unreadable: 0 });
  let now = Date.parse("2026-01-01T00:00:00Z");
  const sink = fileAuditSink(file, () => "lab", () => now, () => {});
  await sink({ procedure: "secrets.list", caller: "owner@example.com", peer: "100.64.0.2", outcome: "served" });
  now += 3_600_000;
  await sink({ procedure: "secrets.set", caller: "owner@example.com", peer: "100.64.0.2", target: "app/token", outcome: "published", commit: "abc" });
  writeFileSync(file, `${readFileSync(file, "utf8")}{"at":"2026`);
  const view = await auditList(realAuditDeps({ file }), { limit: 10 });
  expect(view.unreadable).toBe(1);
  expect(view.rows.map((r) => r.procedure)).toEqual(["secrets.set", "secrets.list"]);
  expect(view.rows[0]).toEqual({ time: now, actor: "owner@example.com", ip: "100.64.0.2", procedure: "secrets.set", target: "app/token",
    outcome: "published", error: null, commit: "abc" });
  expect((await auditList(realAuditDeps({ file }), { limit: 10, since: sinceTime("30m", now) })).rows).toHaveLength(1);
  expect((await auditList(realAuditDeps({ file }), { limit: 1 })).more).toBe(true);
  expect((await auditList(realAuditDeps({ file }), { limit: 10, outcome: "served" })).rows.map((r) => r.procedure)).toEqual(["secrets.list"]);
  // A tail of the file says that older rows were left unread.
  const tail = await auditList(realAuditDeps({ file }, 200), { limit: 10 });
  expect(tail.more).toBe(true);
  expect(tail.rows.length).toBeLessThan(2);
  expect(() => sinceTime("yesterday", now)).toThrow("since:");
});

test("audit is sensitive, not preset, and answers the node owner only", async () => {
  expect(officialPlugins.audit.access).toBe("secret");
  expect(readOnlyPreset()).not.toContain("audit");
  const file = scratch();
  const app = createCoreApp({ node: "lab", version: "test", procedures: auditPlugin(realAuditDeps({ file })), onError: (e) => { throw e; } });
  let login = "owner@example.com";
  const gate = createGate({ now: () => 1, handle: app, fresh: (url) => app.freshPaths.has(url.pathname), allowedLogins: { "guest@example.com": "read" },
    localapi: {
      status: async () => ({ BackendState: "Running", Self: { UserID: 1 }, User: { "1": { LoginName: "owner@example.com" } } }),
      whois: async () => ({ status: 200, body: { UserProfile: { LoginName: login }, Node: { Tags: [] } } }),
    } });
  const call = async (query = "") => (await gate(addressed(`http://100.64.0.1:7710/audit${query}`), { requestIP: () => ({ address: "100.64.0.2", port: 4321 }) })).status;
  expect(await call()).toBe(200);
  expect(await call("?limit=0")).toBe(400);
  expect(await call("?since=soon")).toBe(400);
  expect(await call("?node=lab")).toBe(400);
  login = "guest@example.com";
  expect(await call()).toBe(403);
});
