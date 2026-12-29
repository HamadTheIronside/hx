// `@a,b` and `@tag:x`: a subset behaves like @all, except that a node written out by name is never dropped quietly.
import { afterEach, expect, test } from "bun:test";
import { defineModule } from "@hx-exec/sdk";
import { createCoreApp } from "../src/host/core.ts";
import { publicMain } from "../src/public.ts";
import { makeKit, tsStatus, type Kit } from "./helpers.ts";

const NODES = { "100.64.0.1": "lab", "100.64.0.2": "shed", "100.64.0.3": "barn" } as const;
type Node = typeof NODES[keyof typeof NODES];
const ROSTER = [{ name: "lab", self: true, ip: "100.64.0.1" }, { name: "shed", ip: "100.64.0.2", tags: ["tag:field", "tag:wood"] },
  { name: "barn", ip: "100.64.0.3", tags: ["tag:field"] }];

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((fn) => fn()));

const greenhouse = defineModule("greenhouse", [
  { action: "reading", summary: "Read", method: "GET", path: "/temperature", hx: { readOnly: true, scope: "read" },
    response: { type: "object" }, handler: async () => ({ degrees: 21 }) },
  { action: "water", summary: "Water", method: "POST", path: "/water", hx: { readOnly: false, scope: "actions" },
    response: { type: "object" }, handler: async () => ({ ok: true }) },
]);

/** `offline` peers are down for Tailscale; `bare` ones run a host without the plugin. */
function fleet(opts: { offline?: Node[]; bare?: Node[] } = {}) {
  const hits: string[] = [];
  const spawned: string[][] = [];
  const kit: Kit = makeKit({
    status: tsStatus(ROSTER.map((p) => ({ ...p, online: !opts.offline?.includes(p.name as Node) }))),
    env: { USER: "owner" },
    exec: (argv) => argv[0] === "logger" ? { code: 0, stdout: "", stderr: "" } : undefined,
    spawn: (argv) => { spawned.push(argv); return 0; },
  });
  cleanups.push(kit.cleanup);
  const apps = Object.fromEntries(Object.entries(NODES).map(([ip, node]) =>
    [ip, createCoreApp({ node, version: "test", procedures: opts.bare?.includes(node) ? [] : greenhouse, onError: (e) => { throw e; } })]));
  kit.deps.hostUrl = (peer) => `http://${peer.ips[0]}:7710`;
  kit.deps.fetch = async (url, init) => {
    const { hostname, pathname } = new URL(url);
    if (!pathname.startsWith("/.well-known")) hits.push(`${NODES[hostname as keyof typeof NODES]} ${init?.method ?? "GET"}`);
    return apps[hostname]!(new Request(url, init));
  };
  const run = async (...argv: string[]) => {
    const [out, err] = [kit.out().length, kit.err().length];
    const code = await publicMain(argv, kit.deps);
    return { code, out: kit.out().slice(out), err: kit.err().slice(err) };
  };
  const nodesRead = async (selector: string) => Object.keys(JSON.parse((await run(selector, "greenhouse", "reading", "--json")).out)).sort();
  return { kit, hits, spawned, run, nodesRead };
}

test("a list or a tag calls exactly its members, keyed by node", async () => {
  const f = fleet();
  expect(await f.nodesRead("@lab,shed")).toEqual(["lab", "shed"]);
  expect(await f.nodesRead("@tag:field")).toEqual(["barn", "shed"]);
  expect(await f.nodesRead("@tag:wood")).toEqual(["shed"]);
  expect(await f.nodesRead("@shed,tag:field,lab")).toEqual(["barn", "lab", "shed"]);
  f.hits.length = 0;
  expect((await f.run("@tag:field", "greenhouse", "water", "--yes")).code).toBe(0);
  expect(f.hits.sort()).toEqual(["barn POST", "shed POST"]);
});

test("a name or tag that matches nothing stops before anything is sent", async () => {
  const f = fleet();
  await expect(f.run("@lab,typo", "greenhouse", "water", "--yes")).rejects.toThrow("unknown node @typo. Known: lab, shed, barn");
  await expect(f.run("@tag:sea", "greenhouse", "water", "--yes")).rejects.toThrow("no node has tag:sea. Tags: tag:field, tag:wood");
  await expect(f.run("@lab,", "greenhouse", "water", "--yes")).rejects.toThrow("empty node name");
  expect(f.hits).toEqual([]);
});

test("a named node that is down or lacks the plugin fails a read and is listed; a change is not sent anywhere", async () => {
  const cases: [Parameters<typeof fleet>[0], string][] = [[{ offline: ["barn"] }, "offline"], [{ bare: ["barn"] }, 'does not serve "greenhouse reading"']];
  for (const [opts, why] of cases) {
    const f = fleet(opts);
    const read = await f.run("@lab,barn", "greenhouse", "reading", "--json");
    expect(read.code).toBe(1);
    expect(JSON.parse(read.out).barn).toEqual({ ok: false, status: 0, error: why });
    expect(JSON.parse(read.out).lab.ok).toBe(true);
    f.hits.length = 0;
    await expect(f.run("@lab,barn", "greenhouse", "water", "--yes")).rejects.toThrow("nothing was sent");
    expect(f.hits).toEqual([]);
  }
});

test("a tag takes whatever can answer, like @all", async () => {
  const f = fleet({ offline: ["barn"] });
  const read = await f.run("@tag:field", "greenhouse", "reading", "--json");
  expect(read.code).toBe(0);
  expect(JSON.parse(read.out).barn).toEqual({ ok: false, status: 0, error: "offline", skipped: true });
  f.hits.length = 0;
  expect((await f.run("@tag:field", "greenhouse", "water", "--yes")).code).toBe(0);
  expect(f.hits).toEqual(["shed POST"]);
});

test("nodes, version and the plugin list take a subset; nodes reports tags", async () => {
  const f = fleet();
  const nodes = JSON.parse((await f.run("@tag:field", "nodes", "--json")).out) as { node: string; tags?: string[] }[];
  expect(nodes.map((n) => [n.node, n.tags])).toEqual([["shed", ["tag:field", "tag:wood"]], ["barn", ["tag:field"]]]);
  expect(JSON.parse((await f.run("@lab,barn", "version", "--json")).out).map((r: { node: string }) => r.node)).toEqual(["lab", "barn"]);
  expect((await f.run("@tag:wood", "plugin", "list")).out).not.toContain("@lab");
  expect((await f.run("@lab,shed")).out).toContain("greenhouse");
});

test("run reaches each member, and nothing runs when a named one is offline", async () => {
  const up = fleet();
  expect((await up.run("@tag:field", "run", "--", "uptime")).code).toBe(0);
  expect(up.spawned).toHaveLength(2);

  const down = fleet({ offline: ["barn"] });
  await expect(down.run("@lab,barn", "run", "--", "uptime")).rejects.toThrow("@barn is offline; nothing was run");
  expect(down.spawned).toEqual([]);
  expect((await down.run("@tag:field", "run", "--", "uptime")).err).toContain("skipping offline node barn");
  expect(down.spawned).toHaveLength(1);
});

test("update takes a subset; plugin enable and a rollback stay one node", async () => {
  const f = fleet();
  expect((await f.run("@tag:field", "update")).code).toBe(0);
  expect(f.spawned).toHaveLength(2);
  await expect(f.run("@lab,shed", "plugin", "enable", "svc")).rejects.toThrow("one node at a time");
  await expect(f.run("@tag:field", "update", "--rollback")).rejects.toThrow("usage: hx update");

  const down = fleet({ offline: ["barn"] });
  await expect(down.run("@lab,barn", "update")).rejects.toThrow("@barn is offline; nothing was run");
  expect(down.spawned).toEqual([]);
  expect((await down.run("@tag:field", "update")).err).toContain("@barn: offline, skipped");
  expect(down.spawned).toHaveLength(1);
});

test("commands for one node refuse a subset", async () => {
  const f = fleet();
  await expect(f.run("@lab,shed", "ssh")).rejects.toThrow("usage: hx");
  await expect(f.run("@tag:field", "auth")).rejects.toThrow("usage: hx [@<node>] auth");
  expect(f.spawned).toEqual([]);
});
