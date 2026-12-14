// `hx plugin show <name>`: everything this build knows about an official plugin, without asking a host: what it
// does, its risk, whether this device's host serves it, how to enable it, the settings it takes, and each command
// with its flags (from the schemas compiled into this client, the same ones `hx <plugin> <action> --help` shows).
import { openApiDocument } from "../host/define.ts";
import { officialPlugins, pluginNames, type PluginCatalog } from "../host/plugins.ts";
import { riskOf } from "../plugin-list.ts";
import { noDefaultsHint } from "../plugin-names.ts";
import { parseOperations } from "../spec.ts";
import { HxError } from "../tailnet-inventory.ts";
import type { Deps } from "../types.ts";
import { jsonValue } from "../call-result.ts";
import { operationHelp } from "./dispatch.ts";

export const PLUGIN_SHOW_USAGE = "hx plugin show <name> [--config <file>] [--json]";

/** How a plugin is switched on: one command, a reviewed command, or the host config by hand. */
export function enableText(name: string, catalog: PluginCatalog = officialPlugins): string {
  const plugin = catalog[name]!;
  if (plugin.requiresSettings) return noDefaultsHint(name);
  if (plugin.access === "read") return `hx plugin enable ${name}`;
  return `hx plugin enable ${name}  (prints what it allows and needs --yes or a yes at the prompt)`;
}

export function pluginDetails(name: string, enabled: readonly string[], catalog: PluginCatalog = officialPlugins) {
  if (!Object.hasOwn(catalog, name)) throw new HxError(`unknown plugin "${name}"; official plugins: ${pluginNames(catalog).join(", ")}`, 2);
  const plugin = catalog[name]!;
  const operations = parseOperations(openApiDocument(plugin.procedures(), ""), true);
  return {
    plugin: name, summary: plugin.summary, risk: riskOf(plugin.access), enabled: enabled.includes(name),
    enable: enableText(name, catalog), settings: { ...plugin.settings },
    operations,
    commands: operations.map((op) => ({ action: op.action, summary: op.summary, readOnly: op.readOnly, stream: op.stream,
      flags: op.flags.map((f) => ({ name: f.name, type: f.schema.type ?? "value", required: f.required, ...(f.secret ? { secret: true } : {}),
        ...(f.description ? { description: f.description } : {}) })) })),
  };
}

export function showPlugin(name: string, enabled: readonly string[], json: boolean, deps: Deps, catalog: PluginCatalog = officialPlugins): number {
  const { operations, ...details } = pluginDetails(name, enabled, catalog);
  if (json) { deps.out(jsonValue(details, deps) + "\n"); return 0; }
  const settings = Object.entries(details.settings);
  const width = Math.max(0, ...settings.map(([key]) => key.length));
  const lines = [
    `${name} (${details.risk}): ${details.summary}`,
    `on this device's host: ${details.enabled ? "enabled" : "disabled"}`,
    `enable: ${details.enable}`,
    settings.length ? `settings (host config "settings": {"${name}": {...}}):` : "settings: none",
    ...settings.map(([key, meaning]) => `  ${key.padEnd(width)}  ${meaning}`),
    "restart the host after changing its config",
    "",
    ...operations.map((op) => operationHelp(op, [])),
  ];
  deps.out(lines.join("\n").replace(/\n*$/, "\n"));
  return 0;
}
