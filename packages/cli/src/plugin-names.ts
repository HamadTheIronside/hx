// The official plugin catalog by name: dependency-free, so a client can say how to enable one it does not see.
// The loaders live in host/plugins.ts; a plugin is the user-facing name of an official plugin.
export const OFFICIAL_PLUGINS = ["disk", "specs", "gpu", "health", "logs", "power", "wake", "gap", "secrets", "svc", "docker", "jobs", "audit", "inbox", "exec"] as const;
export type OfficialPluginName = typeof OFFICIAL_PLUGINS[number];

export const isOfficialPlugin = (name: string): name is OfficialPluginName => (OFFICIAL_PLUGINS as readonly string[]).includes(name);

/** Plugins with no defaults: never enabled by `hx plugin enable` or `hx init`, only by hand with their settings. */
export const NO_DEFAULTS: readonly OfficialPluginName[] = ["secrets"];

export const noDefaultsHint = (name: string) =>
  `plugin "${name}" has no defaults: add "${name}" to "plugins" and its settings to "settings" in the host config by hand, then restart hx host`;

export const enableHint = (name: OfficialPluginName) => NO_DEFAULTS.includes(name)
  ? `plugin "${name}" is not enabled on this host; it has no defaults: add "${name}" and its settings to the host config there and restart hx host`
  : `plugin "${name}" is not enabled on this host; run "hx plugin enable ${name}" there and restart hx host`;
