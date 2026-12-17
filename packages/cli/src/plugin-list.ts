// `hx [@<node>|@all] plugin list`: the official plugins compiled into this client, or what each node's host has
// installed (compiled in) and enabled, as its /.well-known/hx advertises. Shared by the public and fleet builds.
import { discover } from "./discovery.ts";
import { table, type TableOpts } from "./format.ts";
import { WELL_KNOWN } from "./host/define.ts";
import { catalogStatus, officialPlugins, unsupportedOn } from "./host/plugins.ts";
import type { Deps, NodeInfo } from "./types.ts";

export const PLUGIN_USAGE = "hx [@<node>|@all] plugin list [--json]";

/** `unsupported`: why this device's host cannot serve it (a Linux-only plugin elsewhere). */
export interface InstalledPlugin { plugin: string; version: string; access: string; risk: string; enabled?: boolean; unsupported?: string; changelog?: string }
export interface NodePlugin { node: string; plugin: string; version: string; access: string; risk: string; enabled: boolean; client: string | null }
export interface NodeWithoutCatalog { node: string; status: string }

const NAME = /^[a-z][a-z0-9]*$/;
const printable = (value: unknown, max = 64) => typeof value === "string" && value.length <= max && /^[\x21-\x7e]+$/.test(value);

/** Anything a host reports beyond read and write counts as the most guarded level. */
/** STATE is configuration, not a running host: say so, or a first-time reader takes "enabled" for "serving". */
const LOCAL_NOTE = "\nSTATE is what a host on this device serves once it runs: its config file, else the read-only default. It does not mean a host is running; `hx host` starts one.\n";
export const riskOf = (access: string) => access === "read" ? "read-only" : access === "write" ? "mutating" : "sensitive";
const state = (enabled: boolean, unsupported?: string) => enabled ? "enabled" : unsupported ? "Linux only" : "disabled";

/** This client's catalog. Changelog paths point into the private repository, so only a fleet build asks for them. */
export function installedPlugins(deps: Pick<Deps, "version"> & Partial<Pick<Deps, "platform">>, changelogs = false, enabled?: readonly string[]): InstalledPlugin[] {
  return catalogStatus(enabled ?? [], deps.version).map(({ name, version, access, enabled: on }) => {
    const unsupported = enabled && deps.platform ? unsupportedOn(name, deps.platform) : undefined;
    return { plugin: name, version, access, risk: riskOf(access), ...(enabled ? { enabled: on } : {}), ...(unsupported ? { unsupported } : {}),
      ...(changelogs ? { changelog: officialPlugins[name as keyof typeof officialPlugins].changelog } : {}) };
  });
}

/** One node's advertised catalog; anything malformed is dropped, a host that advertises none says why. */
export function nodePlugins(info: NodeInfo, client: Map<string, string>): (NodePlugin | NodeWithoutCatalog)[] {
  const node = info.peer.name;
  if (info.status !== "ok" || !info.host) return [{ node, status: info.error ?? info.status }];
  // Only the server host's contract has the well-known documents as procedures; light hosts reserve that path.
  if (!Array.isArray(info.host.plugins)) return [{ node, status: info.doc?.paths[WELL_KNOWN]
    ? "server host (no light-host plugin catalog)" : "no plugin catalog (older hx host)" }];
  return info.host.plugins.flatMap(p => p && NAME.test(String(p.name)) && printable(p.version) && printable(p.access, 16) && typeof p.enabled === "boolean"
    ? [{ node, plugin: p.name, version: p.version, access: p.access, risk: riskOf(p.access), enabled: p.enabled, client: client.get(p.name) ?? null }] : []);
}

export async function pluginCommand(args: { selector?: string; rest: string[]; json: boolean; direct: boolean; changelogs?: boolean; enabled?: readonly string[] }, deps: Deps): Promise<number> {
  if (args.rest.length !== 2 || args.rest[1] !== "list") {
    deps.err(`hx: usage: ${PLUGIN_USAGE}\n`);
    return 2;
  }
  const installed = installedPlugins(deps, args.changelogs, args.enabled);
  // Fit a terminal; names and versions are never cut. Piped output keeps every column whole.
  const fit: TableOpts = { color: deps.tty.stdout && !deps.env.NO_COLOR && deps.env.TERM !== "dumb",
    ...(deps.tty.stdout && deps.columns ? { width: deps.columns } : {}) };
  if (!args.selector) {
    const local = args.enabled !== undefined;
    if (args.json) deps.out(JSON.stringify(installed) + "\n");
    else if (!installed.length) deps.out("(no official plugins in this build)\n");
    else deps.out(table(["PLUGIN", "VERSION", ...(local ? ["STATE"] : []), "RISK", ...(args.changelogs ? ["CHANGELOG"] : [])],
      installed.map(p => [p.plugin, p.version, ...(local ? [state(p.enabled ?? false, p.unsupported)] : []), p.risk, ...(args.changelogs ? [p.changelog ?? "-"] : [])]),
      { ...fit, fixed: [0, 1, 2, 3, 4] }) + "\n" + (local ? LOCAL_NOTE : ""));
    return 0;
  }
  const client = new Map(installed.map(p => [p.plugin, p.version]));
  const nodes = await discover(deps, args.selector, args.direct);
  const rows = nodes.flatMap(info => nodePlugins(info, client));
  if (args.json) { deps.out(JSON.stringify(rows) + "\n"); return 0; }
  const listed = rows.filter((row): row is NodePlugin => !("status" in row));
  const without = rows.filter((row): row is NodeWithoutCatalog => "status" in row);
  const lines: string[] = [];
  if (listed.length) lines.push(table(["NODE", "PLUGIN", "VERSION", "STATE", "RISK"],
    listed.map(row => [`@${row.node}`, row.plugin, row.version, state(row.enabled), row.risk]), { ...fit, fixed: [0, 1, 2, 3, 4] }));
  // Nodes without a catalog say why, under the table.
  if (listed.length && without.length) lines.push("");
  lines.push(...without.map(row => `@${row.node}: ${row.status}`));
  deps.out((lines.length ? lines.join("\n") : "(no nodes)") + "\n");
  return 0;
}
