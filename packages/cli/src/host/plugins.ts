// Official plugins. Thin core rule: anything that touches the machine is a plugin; the core keeps discovery,
// dispatch, the host runtime and the identity gate. Every plugin is compiled into every build and disabled
// until named: the public host defaults to the read-only preset, the fleet host enables the whole catalog
// with settings from site config (fleetPlugins in real.ts).
//
// Adding one (specs, gpu, logs, svc, power, wake, health, secrets ... next):
//   1. Put the module under modules/<name>/ with its own real IO, exporting `<name>Module(deps)` and, when it
//      can run with defaults, a ready `procedures` export (so it also loads by file path). Settings change what a
//      procedure does, never its schema: a client checks a plugin against the schema embedded in its own build.
//   2. Add the name to OFFICIAL_PLUGINS (plugin-names.ts) and an entry below: `access` is the most it can do,
//      `procedures(settings)` builds it from host-supplied settings (site values, an operator) without IO.
//   3. Only `access: "read"` joins the read-only preset. "write" and "secret" plugins are explicit opt-in.
//   4. Start modules/<name>/CHANGELOG.md and point `changelog` at it. Leave `version` unset: the plugin ships in
//      lockstep with the core build version until it is released on its own.
import type { Procedure } from "@hx/sdk";
import { diskModule } from "../../modules/disk/index.ts";
import { realDiskDeps, type RealDiskOptions } from "../../modules/disk/io.ts";
import { enableHint, OFFICIAL_PLUGINS, type OfficialPluginName } from "../plugin-names.ts";

/** The most a plugin can do: read the machine, change it, or handle secrets. */
export type PluginAccess = "read" | "write" | "secret";

/** Fields every catalog entry has, whatever its settings. */
interface PluginInfo {
  summary: string;
  access: PluginAccess;
  /** Its own release version. Unset: lockstep with the core build version (`pluginVersion`). */
  version?: string;
  /** Repository path of the plugin's changelog: `## YYYY.MM.DD` headings, the date part of a build version. */
  changelog: string;
}

export interface OfficialPlugin<Settings = never> extends PluginInfo {
  /** The procedures on the real machine, all in the module of the plugin's name. No IO until a handler runs.
   * `settings` come from the host (fleet: site config); without them the plugin uses its own defaults. */
  procedures: (settings?: Settings) => Procedure[];
}

/** Settings each official plugin accepts from its host. */
export interface PluginSettings {
  disk: RealDiskOptions;
}

export type OfficialCatalog = { readonly [N in OfficialPluginName]: OfficialPlugin<PluginSettings[N]> };
/** A catalog entry as config loading sees it: settings are whatever the host supplies for that name. */
export interface CatalogEntry extends PluginInfo {
  procedures(settings?: unknown): Procedure[];
}
/** Any catalog (tests substitute their own). */
export type PluginCatalog = Readonly<Record<string, CatalogEntry>>;

export const officialPlugins: OfficialCatalog = {
  disk: { summary: "Filesystems, pools and physical disks", access: "read", changelog: "apps/hx/cli/modules/disk/CHANGELOG.md",
    procedures: settings => diskModule(realDiskDeps(settings)) },
};

/** Every plugin's procedures with default settings: the schemas clients embed to recognise official plugins. */
export const allPluginProcedures = (catalog: PluginCatalog = officialPlugins) =>
  pluginNames(catalog).flatMap(name => catalog[name]!.procedures());

/** A plugin's version on a build whose core version is `core`. */
export const pluginVersion = (plugin: Pick<PluginInfo, "version">, core: string) => plugin.version ?? core;

/** What a host advertises about its catalog in /.well-known/hx. */
export interface PluginStatus { name: string; version: string; access: PluginAccess; enabled: boolean }

/** Every plugin compiled into this build, its version and whether this host serves it. */
export function catalogStatus(enabled: readonly string[], core: string, catalog: PluginCatalog = officialPlugins): PluginStatus[] {
  return pluginNames(catalog).map(name => {
    const plugin = catalog[name]!;
    return { name, version: pluginVersion(plugin, core), access: plugin.access, enabled: enabled.includes(name) };
  });
}

export const pluginNames = (catalog: PluginCatalog = officialPlugins) => Object.keys(catalog).sort();

/** What a fresh public host serves without a config: every read-only plugin. */
export const readOnlyPreset = (catalog: PluginCatalog = officialPlugins) =>
  OFFICIAL_PLUGINS.filter(name => catalog[name]?.access === "read");

/** `METHOD /path` of every plugin route that is not enabled -> how to enable it. */
export function disabledRoutes(enabled: readonly string[], catalog: PluginCatalog = officialPlugins): Map<string, string> {
  const routes = new Map<string, string>();
  for (const name of OFFICIAL_PLUGINS) {
    const plugin = catalog[name];
    if (!plugin || enabled.includes(name)) continue;
    for (const p of plugin.procedures()) routes.set(`${p.method} ${p.path}`, enableHint(name));
  }
  return routes;
}
