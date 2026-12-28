// The host config file's schema versions. A file names its version in `schemaVersion`; a file without one is
// schema 1 (hx 0.1: plugins, modules, settings). Older files are migrated in memory, one version at a time, and
// never rewritten, so a 0.1 config keeps working unchanged. A file newer than this build is refused rather than
// half-understood: an access rule hx cannot read must never be dropped silently. Schema 3 adds `operator`, and
// later the optional `listen` and the plugin-limited `allowedLogins` entry: an hx without them refuses the file.
import { isIP } from "node:net";
import type { AllowedLogins, Ceiling, PluginLimit } from "./gate.ts";

export const HOST_CONFIG_SCHEMA = 3;

/** The current shape, after migration. */
export interface HostConfig {
  schemaVersion: typeof HOST_CONFIG_SCHEMA;
  plugins: string[];
  modules: string[];
  settings: Record<string, unknown>;
  /** Callers admitted besides the owner: a login or `tag:<name>` -> `read`, `write` or a plugin limit. */
  allowedLogins: AllowedLogins;
  /** The account operator-only procedures run as; unset, the host refuses them. */
  operator?: Operator;
  /** The IP address to bind instead of this node's Tailscale address (a host behind a forwarded port). */
  listen?: string;
}

/** A local account: its name and home directory. */
export interface Operator { user: string; home: string }

const V1_KEYS = ["plugins", "modules", "settings"];
const V2_KEYS = ["schemaVersion", ...V1_KEYS, "allowedLogins"];
const V3_KEYS = [...V2_KEYS, "operator", "listen"];

export const CONFIG_SHAPE = `{"schemaVersion": ${HOST_CONFIG_SCHEMA}, "plugins": ["disk"], "modules": ["./plugin.ts"], "settings": {"<plugin>": {...}}, ` +
  `"allowedLogins": {"friend@example.com": "read", "tag:monitor": "read"}, "operator": {"user": "alice", "home": "/home/alice"}, "listen": "0.0.0.0"} ` +
  `(all optional; modules lists your own plugins as local file paths only; settings only for listed plugins; allowedLogins ceilings are "read" or "write", ` +
  `or {"ceiling": "read" | "write", "plugins": ["<plugin>"]} to admit to those plugins only)`;

export class ConfigError extends Error {}

export function localPath(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && !/^(?:[\w+.-]+:|\/\/)/.test(value.trim()) && !value.includes("\0");
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const LOGIN = /^[^\s@]+@[^\s@]+$/;
const TAG = /^tag:[a-z0-9][a-z0-9-]*$/i;

function common(config: Record<string, unknown>) {
  const plugins: unknown = config.plugins ?? [];
  const modules: unknown = config.modules ?? [];
  const settings: unknown = config.settings ?? {};
  if (!Array.isArray(plugins) || !Array.isArray(modules) || !modules.every(localPath) ||
      !plugins.every(name => typeof name === "string") || !isObject(settings)) throw new ConfigError(`expected ${CONFIG_SHAPE}`);
  return { plugins: plugins as string[], modules: modules as string[], settings };
}

const PLUGIN = /^[a-z][a-z0-9]*$/;

function pluginLimit(name: string, value: Record<string, unknown>, schema: number): PluginLimit {
  const fail = () => new ConfigError(`allowedLogins: "${name}" must be {"ceiling": "read" | "write", "plugins": ["<plugin>", ...]} with at least one plugin and no other keys`);
  if (schema < 3) throw new ConfigError(`allowedLogins: "${name}" limits plugins, which needs "schemaVersion": 3`);
  const { ceiling, plugins } = value;
  if (Object.keys(value).some(key => key !== "ceiling" && key !== "plugins") || (ceiling !== "read" && ceiling !== "write") ||
      !Array.isArray(plugins) || !plugins.length || !plugins.every(plugin => typeof plugin === "string" && PLUGIN.test(plugin)) ||
      new Set(plugins).size !== plugins.length) throw fail();
  return { ceiling, plugins: plugins as string[] };
}

function allowed(value: unknown, schema: number): AllowedLogins {
  if (value === undefined) return {};
  if (!isObject(value)) throw new ConfigError(`allowedLogins: expected {"<login or tag:name>": "read" | "write"}`);
  const out: Record<string, Ceiling | PluginLimit> = {};
  const seen = new Set<string>();
  for (const [name, entry] of Object.entries(value)) {
    if (!LOGIN.test(name) && !TAG.test(name)) throw new ConfigError(`allowedLogins: "${name}" is neither a login (name@domain) nor a tag (tag:name)`);
    if (!isObject(entry) && entry !== "read" && entry !== "write") throw new ConfigError(`allowedLogins: "${name}" must be "read" or "write"`);
    const key = name.toLowerCase();
    if (seen.has(key)) throw new ConfigError(`allowedLogins: "${name}" is listed twice`);
    seen.add(key);
    out[name] = isObject(entry) ? pluginLimit(name, entry, schema) : entry as Ceiling;
  }
  return out;
}

const USER = /^[a-z_][a-z0-9_-]{0,31}$/;

function operator(value: unknown): Operator {
  if (!isObject(value) || Object.keys(value).some(key => key !== "user" && key !== "home")) throw new ConfigError(`operator: expected {"user": "<account>", "home": "/home/<account>"}`);
  const { user, home } = value;
  if (typeof user !== "string" || !USER.test(user) || user === "root") throw new ConfigError(`operator.user: expected a local account name other than root`);
  if (typeof home !== "string" || !home.startsWith("/") || home.includes("\0") || home.split("/").includes("..")) throw new ConfigError(`operator.home: expected an absolute path`);
  return { user, home };
}

function listen(value: unknown): string {
  if (typeof value !== "string" || !isIP(value)) throw new ConfigError(`listen: expected an IP address such as "0.0.0.0"`);
  return value;
}

/** Validate a file of any supported schema and bring it to the current one. `from` is the file's own version. */
export function migrateHostConfig(raw: unknown): { config: HostConfig; from: number } {
  if (!isObject(raw)) throw new ConfigError(`expected ${CONFIG_SHAPE}`);
  const version = raw.schemaVersion;
  if (version === undefined) {
    // Schema 1 (hx 0.1): exactly the keys it had, at least one of them. New keys need the new version, so an
    // older hx reading a newer file fails on the unknown key instead of ignoring it.
    const keys = Object.keys(raw);
    if (!keys.length || keys.some(key => !V1_KEYS.includes(key))) {
      if (keys.includes("allowedLogins")) throw new ConfigError(`allowedLogins needs "schemaVersion": 2`);
      if (keys.includes("listen")) throw new ConfigError(`listen needs "schemaVersion": 3`);
      throw new ConfigError(`expected ${CONFIG_SHAPE}`);
    }
    return { config: { schemaVersion: HOST_CONFIG_SCHEMA, ...common(raw), allowedLogins: {} }, from: 1 };
  }
  if (!Number.isInteger(version) || (version as number) < 1) throw new ConfigError(`schemaVersion: expected a whole number from 1 to ${HOST_CONFIG_SCHEMA}`);
  if ((version as number) > HOST_CONFIG_SCHEMA) {
    throw new ConfigError(`schemaVersion ${version} is newer than this hx understands (up to ${HOST_CONFIG_SCHEMA}); update hx`);
  }
  if (version === 1) {
    const { schemaVersion: _, ...rest } = raw;
    return { config: migrateHostConfig(rest).config, from: 1 };
  }
  if (version === 2) {
    if (Object.keys(raw).some(key => !V2_KEYS.includes(key))) {
      if ("operator" in raw) throw new ConfigError(`operator needs "schemaVersion": 3`);
      if ("listen" in raw) throw new ConfigError(`listen needs "schemaVersion": 3`);
      throw new ConfigError(`expected ${CONFIG_SHAPE}`);
    }
    return { config: { schemaVersion: HOST_CONFIG_SCHEMA, ...common(raw), allowedLogins: allowed(raw.allowedLogins, 2) }, from: 2 };
  }
  if (Object.keys(raw).some(key => !V3_KEYS.includes(key))) throw new ConfigError(`expected ${CONFIG_SHAPE}`);
  return { config: { schemaVersion: HOST_CONFIG_SCHEMA, ...common(raw), allowedLogins: allowed(raw.allowedLogins, 3),
    ...(raw.operator !== undefined ? { operator: operator(raw.operator) } : {}),
    ...(raw.listen !== undefined ? { listen: listen(raw.listen) } : {}) }, from: 3 };
}
