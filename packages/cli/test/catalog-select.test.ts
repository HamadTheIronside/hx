import { describe, expect, test } from "bun:test";
import { selectTargets, type Catalog, type Hosted } from "../src/catalog.ts";
import { HxError } from "../src/tailnet-inventory.ts";
import type { NodeInfo, Operation } from "../src/types.ts";

type Origin = "builtin" | "plugin" | "module";
const op = (module: string, action: string): Operation => ({ id: `${module}.${action}`, module, action, method: "GET", path: `/${module}/${action}`,
  summary: "", readOnly: true, scope: "read", confirm: false, stream: false, flags: [], hasBody: false });
/** A light host advertises each plugin's origin; a server host (`origin` undefined) advertises none. */
const node = (name: string, self: boolean, origins?: Record<string, Origin>): NodeInfo => ({
  peer: { name, self, online: true, ips: [], dns: "" } as unknown as NodeInfo["peer"], status: "ok",
  host: { node: name, version: "t", contractHash: "h", openapi: "/o", ...(origins ? { modules: Object.entries(origins).map(([n, origin]) => ({ name: n, origin, hash: "x" })) } : {}) },
});

function setup(module: string, hosts: [NodeInfo, string[]][]) {
  const cat: Catalog = new Map([[module, hosts.map(([n, actions]): Hosted => ({ node: n, ops: actions.map((a) => op(module, a)) }))]]);
  return { cat, nodes: hosts.map(([n]) => n) };
}
const pick = (module: string, action: string, hosts: [NodeInfo, string[]][]) => {
  const { cat, nodes } = setup(module, hosts);
  return selectTargets(cat, nodes, module, action).map((t) => t.node.peer.name);
};

describe("bare plugin routing", () => {
  const server = node("server", false);
  test("an official plugin on this node does not take a bare call from the server's own implementation", () => {
    const self = node("laptop", true, { docker: "plugin" });
    const other = node("desktop", false, { docker: "plugin" });
    expect(pick("docker", "containers", [[self, ["containers"]], [other, ["containers"]], [server, ["containers"]]])).toEqual(["server"]);
  });
  test("this node's builtin still wins over the server's", () => {
    expect(pick("svc", "list", [[node("laptop", true, { svc: "builtin" }), ["list"]], [server, ["list"]]])).toEqual(["laptop"]);
  });
  test("a local plugin file counts as the node's own implementation", () => {
    expect(pick("report", "weekly", [[node("laptop", true, { report: "module" }), ["weekly"]], [node("desktop", false, { report: "plugin" }), ["weekly"]]])).toEqual(["laptop"]);
  });
  test("among official plugins only, this node wins", () => {
    expect(pick("health", "check", [[node("desktop", false, { health: "plugin" }), ["check"]], [node("laptop", true, { health: "plugin" }), ["check"]]])).toEqual(["laptop"]);
  });
  test("an action only the plugin copies have still routes to them", () => {
    expect(pick("jobs", "status", [[node("laptop", true, { jobs: "plugin" }), ["list", "status"]], [server, ["list", "run"]]])).toEqual(["laptop"]);
  });
  test("several equal hosts without this node stay ambiguous and name only the tied hosts", () => {
    const hosts: [NodeInfo, string[]][] = [[node("desktop", false, { health: "plugin" }), ["check"]], [node("spare", false, { health: "plugin" }), ["check"]]];
    expect(() => pick("health", "check", hosts)).toThrow(HxError);
    expect(() => pick("health", "check", hosts)).toThrow("(desktop, spare)");
    const two: [NodeInfo, string[]][] = [[node("a", false, { svc: "builtin" }), ["list"]], [server, ["list"]], [node("b", true, { svc: "plugin" }), ["list"]]];
    expect(() => pick("svc", "list", two)).toThrow("(a, server)");
  });
});
