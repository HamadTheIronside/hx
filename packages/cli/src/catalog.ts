// plugin -> node -> operations, and target selection (@node / @all / auto).
import { HxError, isGroup, selectPeer } from "./discovery.ts";
import { parseOperations } from "./spec.ts";
import type { NodeInfo, Operation } from "./types.ts";

export interface Hosted {
  node: NodeInfo;
  ops: Operation[];
}

/** plugin name -> hosts that serve it (ordered: self first, then by name). */
export type Catalog = Map<string, Hosted[]>;

export function buildCatalog(nodes: NodeInfo[]): Catalog {
  const cat: Catalog = new Map();
  const ordered = [...nodes].sort((a, b) => Number(b.peer.self) - Number(a.peer.self) || a.peer.name.localeCompare(b.peer.name));
  for (const node of ordered) {
    if (node.status !== "ok" || !node.doc) continue;
    const byPlugin = new Map<string, Operation[]>();
    for (const op of parseOperations(node.doc)) byPlugin.set(op.module, [...(byPlugin.get(op.module) ?? []), op]);
    for (const [module, ops] of byPlugin) cat.set(module, [...(cat.get(module) ?? []), { node, ops }]);
  }
  return cat;
}

export interface Target {
  node: NodeInfo;
  op: Operation;
}

/** The catalog and the live action list can disagree on older hosts. */
export function checkEnabledWithoutActions(node: NodeInfo, module: string) {
  if (Array.isArray(node.host?.plugins) && node.host.plugins.some(p => p?.name === module && p.enabled === true)) {
    throw new HxError(`@${node.peer.name} lists plugin "${module}" as enabled but advertises no actions. Check the host version.`, 2);
  }
}

export function selectTargets(cat: Catalog, nodes: NodeInfo[], module: string, action: string, selector?: string): Target[] {
  const hosts = cat.get(module);
  const known = [...cat.keys()].sort().join(", ") || "(none discovered)";

  if (selector && !isGroup(selector)) {
    const node = selectPeer(nodes, selector, (n) => n.peer);
    if (node.status === "offline") throw new HxError(`@${node.peer.name} is offline`);
    if (node.status !== "ok") throw new HxError(`@${node.peer.name} has no reachable hx host (${node.error ?? node.status})`);
    const h = hosts?.find((x) => x.node === node);
    if (!h) checkEnabledWithoutActions(node, module);
    if (!h) throw new HxError(`@${node.peer.name} does not host plugin "${module}"`, 2);
    return [{ node, op: findOp(h, module, action, node.peer.name) }];
  }

  if (!hosts?.length) throw new HxError(`unknown plugin "${module}". Available plugins: ${known}`, 2);
  const withAction = hosts.filter((h) => h.ops.some((o) => o.action === action));
  if (!withAction.length) {
    const actions = [...new Set(hosts.flatMap((h) => h.ops.map((o) => o.action)))].sort().join(", ");
    throw new HxError(`plugin "${module}" has no action "${action}". Actions: ${actions}`, 2);
  }
  if (selector) return withAction.map((h) => ({ node: h.node, op: findOp(h, module, action, h.node.peer.name) }));
  const h = preferredHost(withAction, module);
  if (!h) {
    const tied = preferredTier(withAction, module);
    throw new HxError(`plugin "${module}" is hosted on several nodes (${tied.map((x) => x.node.peer.name).join(", ")}); pick one with @<node> or use @all`, 2);
  }
  return [{ node: h.node, op: findOp(h, module, action, h.node.peer.name) }];
}

/** True when the node serves `module` as an official plugin enabled by name. A server host lists no plugins. */
export function servesOfficialPlugin(node: NodeInfo, module: string): boolean {
  return node.host?.modules?.find((m) => m.name === module)?.origin === "plugin";
}

/**
 * The hosts a call without @node may go to. An official plugin enabled on a node is that machine's copy; a node's
 * own implementation of the same name (a builtin, a local plugin, the server's fleet service) is what the name
 * meant before the plugin was switched on, so it comes first and enabling a plugin never moves a bare command.
 */
export function preferredTier(hosts: Hosted[], module: string): Hosted[] {
  const own = hosts.filter((h) => !servesOfficialPlugin(h.node, module));
  return own.length ? own : hosts;
}

/** Where a call without @node goes: the one preferred host, else this node among them, else none (ambiguous). */
export function preferredHost(hosts: Hosted[], module: string): Hosted | undefined {
  const tier = preferredTier(hosts, module);
  return tier.length === 1 ? tier[0] : tier.find((h) => h.node.peer.self);
}

function findOp(h: Hosted, module: string, action: string, node: string): Operation {
  const op = h.ops.find((o) => o.action === action);
  if (!op) {
    throw new HxError(`plugin "${module}" on @${node} has no action "${action}". Actions: ${h.ops.map((o) => o.action).join(", ")}`, 2);
  }
  return op;
}