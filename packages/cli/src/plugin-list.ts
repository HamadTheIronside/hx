// `hx [@<node>|@all] plugin list`: the official plugins compiled into this client, or what each node's host has
// installed (compiled in) and enabled, as its /.well-known/hx advertises. Shared by the public and fleet builds.
import { discover } from "./discovery.ts";
import { WELL_KNOWN } from "./host/define.ts";
import { catalogStatus, officialPlugins } from "./host/plugins.ts";
import type { Deps, NodeInfo } from "./types.ts";

export const PLUGIN_USAGE = "hx [@<node>|@all] plugin list [--json]";

export interface InstalledPlugin { plugin: string; version: string; access: string; changelog?: string }
export interface NodePlugin { node: string; plugin: string; version: string; access: string; enabled: boolean; client: string | null }
export interface NodeWithoutCatalog { node: string; status: string }

const NAME = /^[a-z][a-z0-9]*$/;
const printable = (value: unknown, max = 64) => typeof value === "string" && value.length <= max && /^[\x21-\x7e]+$/.test(value);

/** This client's catalog. Changelog paths point into the private repository, so only a fleet build asks for them. */
export function installedPlugins(deps: Pick<Deps, "version">, changelogs = false): InstalledPlugin[] {
  return catalogStatus([], deps.version).map(({ name, version, access }) => ({ plugin: name, version, access,
    ...(changelogs ? { changelog: officialPlugins[name as keyof typeof officialPlugins].changelog } : {}) }));
}

/** One node's advertised catalog; anything malformed is dropped, a host that advertises none says why. */
export function nodePlugins(info: NodeInfo, client: Map<string, string>): (NodePlugin | NodeWithoutCatalog)[] {
  const node = info.peer.name;
  if (info.status !== "ok" || !info.host) return [{ node, status: info.error ?? info.status }];
  // Only the server host's contract has the well-known documents as procedures; light hosts reserve that path.
  if (!Array.isArray(info.host.plugins)) return [{ node, status: info.doc?.paths[WELL_KNOWN]
    ? "server host (no light-host plugin catalog)" : "no plugin catalog (older hx host)" }];
  return info.host.plugins.flatMap(p => p && NAME.test(String(p.name)) && printable(p.version) && printable(p.access, 16) && typeof p.enabled === "boolean"
    ? [{ node, plugin: p.name, version: p.version, access: p.access, enabled: p.enabled, client: client.get(p.name) ?? null }] : []);
}

export async function pluginCommand(args: { selector?: string; rest: string[]; json: boolean; direct: boolean; changelogs?: boolean }, deps: Deps): Promise<number> {
  if (args.rest.length !== 2 || args.rest[1] !== "list") {
    deps.err(`hx: usage: ${PLUGIN_USAGE}\n`);
    return 2;
  }
  const installed = installedPlugins(deps, args.changelogs);
  if (!args.selector) {
    deps.out(args.json ? JSON.stringify(installed) + "\n"
      : installed.map(p => `${p.plugin.padEnd(10)} ${p.version.padEnd(22)} ${p.changelog ? `${p.access.padEnd(6)} ${p.changelog}` : p.access}\n`).join(""));
    return 0;
  }
  const client = new Map(installed.map(p => [p.plugin, p.version]));
  const nodes = await discover(deps, args.selector === "all" ? undefined : args.selector, args.direct);
  const rows = nodes.flatMap(info => nodePlugins(info, client));
  if (args.json) { deps.out(JSON.stringify(rows) + "\n"); return 0; }
  deps.out(rows.map(row => "status" in row ? `@${row.node}  ${row.status}\n`
    : `@${row.node}  ${row.plugin.padEnd(10)} ${row.version.padEnd(22)} ${(row.enabled ? "enabled" : "disabled").padEnd(8)} ${row.access}\n`).join(""));
  return 0;
}
