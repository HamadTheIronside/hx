// `hx plugin enable|disable` and `hx init`'s host setup (public client): edit the host config on this device.
// A running host keeps its plugins until it restarts: `--restart` does that for the boot service.
import { resolve } from "node:path";
import { enablePlugins } from "./host/config.ts";
import { hostConfigPath, readHostConfigFile, SYSTEM_HOST_CONFIG, writeHostConfigFile, type HostConfigFile } from "./host/config-file.ts";
import { HOST_PLATFORMS, officialPlugins, pluginNames, readOnlyPreset, unsupportedOn, type PluginCatalog } from "./host/plugins.ts";
import { bootService, HOST_SERVICE, restartHostService } from "./host/service.ts";
import { AGENT_LABEL, bootAgent } from "./host/launchd.ts";
import { HxError } from "./discovery.ts";
import { riskOf } from "./plugin-list.ts";
import { noDefaultsHint } from "./plugin-names.ts";
import type { Deps } from "./types.ts";

export const MANAGE_USAGE = "hx plugin enable|disable <name> [--config <file>] [--restart] [--yes] | hx @<node> plugin enable|disable <name>";

export interface ManageOptions { config?: string; yes?: boolean; restart?: boolean; catalog?: PluginCatalog }

/** The plugins this device's host serves: its config (`fallback` when none is named), else the read-only preset. */
export async function hostPlugins(deps: Deps, options: ManageOptions = {}, fallback?: string) {
  const path = options.config ?? fallback ?? hostConfigPath(deps);
  const file = await readHostConfigFile(path);
  if (!file && options.config) throw new HxError(`host config ${path}: cannot read file`, 2);
  return { path, file, plugins: file?.plugins ?? readOnlyPreset(options.catalog ?? officialPlugins, deps.platform) };
}

function knownPlugin(name: string, catalog: PluginCatalog) {
  const plugin = Object.hasOwn(catalog, name) ? catalog[name] : undefined;
  if (!plugin) throw new HxError(`unknown plugin "${name}"; official plugins: ${pluginNames(catalog).join(", ")}`, 2);
  return plugin;
}

/** A plugin this tool may switch on: known, runs here, and with defaults (secrets is configured by hand, never here). */
function enablable(name: string, catalog: PluginCatalog, platform: string) {
  const plugin = knownPlugin(name, catalog);
  const unsupported = unsupportedOn(name, platform, catalog);
  if (unsupported) throw new HxError(`${unsupported}; this host cannot serve it`, 2);
  if (plugin.requiresSettings) throw new HxError(noDefaultsHint(name), 2);
  return plugin;
}

/** What enabling a plugin lets your other devices do here. Builds the procedures; runs none. */
export function capabilities(name: string, catalog: PluginCatalog = officialPlugins): string {
  const plugin = knownPlugin(name, catalog);
  const actions = (plugin.requiresSettings ? plugin.procedures() : enablePlugins([], new Map(), [name], { catalog }))
    .map(p => `  ${p.module} ${p.action}  ${p.summary}${p.hx.readOnly ? "" : "  [changes state]"}\n`);
  return `${name} (${riskOf(plugin.access)}): ${plugin.summary}\n${actions.join("")}`;
}

/** Mutating and sensitive plugins are shown in full and need a yes. Returns false when declined. */
async function approve(names: string[], deps: Deps, options: ManageOptions): Promise<boolean> {
  const catalog = options.catalog ?? officialPlugins;
  const risky = names.filter(name => knownPlugin(name, catalog).access !== "read");
  if (!risky.length) return true;
  for (const name of risky) deps.out(capabilities(name, catalog));
  if (options.yes) return true;
  if (!(deps.tty.stdin && deps.tty.stderr)) throw new HxError(`enabling ${risky.join(", ")} needs confirmation; pass --yes`, 2);
  return deps.prompt(`Let your tailnet devices do this here? [y/N] `);
}

/** The config naming exactly `plugins`. Settings may only name listed plugins, so the others' go. */
function withPlugins(file: HostConfigFile | undefined, plugins: string[]) {
  const { settings, ...rest } = file ?? {};
  const entries = Object.entries(settings ?? {});
  const kept = entries.filter(([name]) => plugins.includes(name));
  return {
    next: { ...rest, plugins, ...(kept.length ? { settings: Object.fromEntries(kept) } : {}) },
    dropped: entries.filter(([name]) => !plugins.includes(name)).map(([name]) => name),
  };
}

/** Settings are the owner's own words: removing them needs a yes. */
async function approveDrop(dropped: string[], deps: Deps, options: ManageOptions): Promise<boolean> {
  if (!dropped.length) return true;
  deps.out(`This removes the settings for ${dropped.join(", ")} from the host config.\n`);
  if (options.yes) return true;
  if (!(deps.tty.stdin && deps.tty.stderr)) throw new HxError(`removing the settings for ${dropped.join(", ")} needs confirmation; pass --yes`, 2);
  return deps.prompt("Remove them? [y/N] ");
}

/** Never restarts anything; says what would pick the change up. */
async function restartHint(deps: Deps, path: string): Promise<string> {
  const custom = path !== hostConfigPath(deps);
  const own = `restarting hx host${custom ? ` --config ${path}` : ""}; a running host keeps its old plugins.\n`;
  if (deps.platform === "darwin") {
    const agent = await bootAgent(deps).catch(() => undefined);
    if (!agent) return `Not restarted. Apply by ${own}`;
    if (agent.config === path) return `Not restarted. Apply with: launchctl kickstart -k ${agent.target} (or --restart)\n`;
    return `Not restarted. The ${AGENT_LABEL} agent does not read this file (it reads ${agent.config}).\nApply this one by ${own}`;
  }
  if (deps.platform !== "linux" || (await deps.exec(["systemctl", "is-enabled", "--quiet", HOST_SERVICE])).code !== 0) {
    return `Not restarted. Apply by ${own}`;
  }
  // The service runs as root, so it reads only the system-wide file.
  if (deps.isRoot && !custom) return `Not restarted. Apply with: systemctl restart ${HOST_SERVICE}\n`;
  return `Not restarted. The ${HOST_SERVICE} service does not read this file (it reads ${SYSTEM_HOST_CONFIG}; use sudo to edit that).\n` +
    `Apply this one by ${own}`;
}

export async function managePlugin(action: "enable" | "disable", name: string, deps: Deps, options: ManageOptions = {}): Promise<number> {
  const catalog = options.catalog ?? officialPlugins;
  // --restart applies the change to the boot service, so it is that service's file that must change.
  const service = options.restart ? await bootService(deps) : undefined;
  if (service && options.config && resolve(options.config) !== service.config) {
    throw new HxError(`the ${HOST_SERVICE} service reads ${service.config}, not ${options.config}; nothing changed`, 2);
  }
  const { path, file, plugins } = await hostPlugins(deps, options, service?.config);
  const enabled = plugins.includes(name);
  // A stale name the catalog no longer has can still be disabled out of the file.
  if (action === "enable" && !enabled) enablable(name, catalog, deps.platform);
  else if (!enabled) knownPlugin(name, catalog);
  if (enabled === (action === "enable")) {
    deps.out(`${name} is already ${action}d (${file ? path : "read-only preset; no config file"})\n`);
    // A rerun converges: the file may have changed without the service picking it up.
    return service && !(await restartHostService(deps)) ? 1 : 0;
  }
  if (action === "enable") {
    // approve() prints what a mutating or sensitive plugin allows; a read-only one is printed here.
    if (knownPlugin(name, catalog).access === "read") deps.out(capabilities(name, catalog));
  }
  const { next, dropped } = withPlugins(file, action === "enable" ? [...plugins, name] : plugins.filter(p => p !== name));
  if ((action === "enable" && !(await approve([name], deps, options))) || !(await approveDrop(dropped, deps, options))) {
    deps.out("nothing changed\n");
    return 1;
  }
  await writeHostConfigFile(path, next, deps, catalog);
  deps.out(`${action}d ${name} in ${path}\n`);
  if (service) return (await restartHostService(deps)) ? 0 : 1;
  deps.out(await restartHint(deps, path));
  return 0;
}

/** `--plugins a,b`, `read-only` or `none`. */
export function parsePluginList(raw: string, catalog: PluginCatalog = officialPlugins, platform: string = process.platform): string[] {
  if (raw === "read-only") return [...readOnlyPreset(catalog, platform)];
  if (raw === "none") return [];
  const names = [...new Set(raw.split(",").map(n => n.trim()).filter(Boolean))];
  if (!names.length) throw new HxError("--plugins needs a comma-separated list, read-only or none", 2);
  for (const name of names) enablable(name, catalog, platform);
  return names;
}

/**
 * The host setup `hx init` runs after sign-in. With `plugins` the config names exactly those; otherwise a
 * terminal is offered the read-only preset once. Consent is asked here, before init changes anything.
 */
export async function initHostSetup(deps: Deps, plugins: string | undefined, options: ManageOptions & { dryRun: boolean }) {
  const catalog = options.catalog ?? officialPlugins;
  if (!HOST_PLATFORMS.includes(deps.platform)) {
    if (plugins !== undefined) throw new HxError("--plugins configures hx host, which runs on Linux and macOS", 2);
    return undefined;
  }
  const path = hostConfigPath(deps);
  const names = plugins === undefined ? undefined : parsePluginList(plugins, catalog, deps.platform);
  const file = await readHostConfigFile(path);
  const write = async (next: HostConfigFile) => {
    await writeHostConfigFile(path, next, deps, catalog);
    deps.out(`\nhx host plugins: ${next.plugins.join(", ") || "none"} (${path})\nStart or restart hx host to serve them.\n`);
    return 0;
  };
  if (names) {
    const { next, dropped } = withPlugins(file, names);
    if (!options.dryRun && (!(await approve(names.filter(n => !file?.plugins.includes(n)), deps, options)) ||
        !(await approveDrop(dropped, deps, options)))) {
      throw new HxError("plugins not confirmed; nothing changed", 1);
    }
    return { enabled: true, plan: `Set hx host plugins to ${names.join(", ") || "none"} (${path})`, run: () => write(next) };
  }
  // The owner's choice stands, and without a terminal nothing is written unasked.
  if (file || !(deps.tty.stdin && deps.tty.stderr)) return undefined;
  const preset = [...readOnlyPreset(catalog, deps.platform)];
  return {
    enabled: true,
    plan: `Offer the read-only hx host preset (${preset.join(", ")})  [optional]`,
    run: async () => /^(?:|y|yes)$/i.test((await deps.ask(`Set up hx host with the read-only preset (${preset.join(", ")})? [Y/n] `)).trim())
      ? write({ plugins: preset }) : 0,
  };
}
