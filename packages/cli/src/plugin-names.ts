// The official plugin catalog by name: dependency-free, so a client can say how to enable one it does not see.
// The loaders live in host/plugins.ts; a plugin is the user-facing name of an official module.
export const OFFICIAL_PLUGINS = ["disk", "specs", "gpu", "health", "power", "wake"] as const;
export type OfficialPluginName = typeof OFFICIAL_PLUGINS[number];

export const isOfficialPlugin = (name: string): name is OfficialPluginName => (OFFICIAL_PLUGINS as readonly string[]).includes(name);

export const enableHint = (name: OfficialPluginName) =>
  `plugin "${name}" is not enabled on this host; add "${name}" to "plugins" in its host config and restart hx host`;
