// module -> node -> operations, and target selection (@node / @all / auto).
import { HxError, selectPeer } from "./discovery.ts";
import { parseOperations } from "./spec.ts";
import type { NodeInfo, Operation } from "./types.ts";

export interface Hosted {
  node: NodeInfo;
  ops: Operation[];
}

/** module name -> hosts that serve it (ordered: self first, then by name). */
export type Catalog = Map<string, Hosted[]>;

export function buildCatalog(nodes: NodeInfo[]): Catalog {
  const cat: Catalog = new Map();
  const ordered = [...nodes].sort((a, b) => Number(b.peer.self) - Number(a.peer.self) || a.peer.name.localeCompare(b.peer.name));
  for (const node of ordered) {
    if (node.status !== "ok" || !node.doc) continue;
    const byModule = new Map<string, Operation[]>();
    for (const op of parseOperations(node.doc)) byModule.set(op.module, [...(byModule.get(op.module) ?? []), op]);
    for (const [module, ops] of byModule) cat.set(module, [...(cat.get(module) ?? []), { node, ops }]);
  }
  return cat;
}

export interface Target {
  node: NodeInfo;
  op: Operation;
}

export function selectTargets(cat: Catalog, nodes: NodeInfo[], module: string, action: string, selector?: string): Target[] {
  const hosts = cat.get(module);
  const known = [...cat.keys()].sort().join(", ") || "(none discovered)";

  if (selector && selector !== "all") {
    const node = selectPeer(nodes, selector, (n) => n.peer);
    if (node.status === "offline") throw new HxError(`@${node.peer.name} is offline`);
    if (node.status !== "ok") throw new HxError(`@${node.peer.name} has no reachable hx host (${node.error ?? node.status})`);
    const h = hosts?.find((x) => x.node === node);
    if (!h) throw new HxError(`@${node.peer.name} does not host plugin "${module}"`, 2);
    return [{ node, op: findOp(h, module, action, node.peer.name) }];
  }

  if (!hosts?.length) throw new HxError(`unknown plugin "${module}". Available plugins: ${known}`, 2);
  const withAction = hosts.filter((h) => h.ops.some((o) => o.action === action));
  if (!withAction.length) {
    const actions = [...new Set(hosts.flatMap((h) => h.ops.map((o) => o.action)))].sort().join(", ");
    throw new HxError(`plugin "${module}" has no action "${action}". Actions: ${actions}`, 2);
  }
  if (selector === "all") return withAction.map((h) => ({ node: h.node, op: findOp(h, module, action, h.node.peer.name) }));
  if (withAction.length > 1) {
    const self = withAction.find((h) => h.node.peer.self);
    if (!self) {
      throw new HxError(`plugin "${module}" is hosted on several nodes (${withAction.map((h) => h.node.peer.name).join(", ")}); pick one with @<node> or use @all`, 2);
    }
    return [{ node: self.node, op: findOp(self, module, action, self.node.peer.name) }];
  }
  const h = withAction[0]!;
  return [{ node: h.node, op: findOp(h, module, action, h.node.peer.name) }];
}

function findOp(h: Hosted, module: string, action: string, node: string): Operation {
  const op = h.ops.find((o) => o.action === action);
  if (!op) {
    throw new HxError(`plugin "${module}" on @${node} has no action "${action}". Actions: ${h.ops.map((o) => o.action).join(", ")}`, 2);
  }
  return op;
}