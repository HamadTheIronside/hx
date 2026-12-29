import * as sdk from "@hx-exec/sdk";
import type { PluginJob, PluginStart, Procedure, Route } from "@hx-exec/sdk";
import { readFile, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { HxError } from "../discovery.ts";
import type { PluginOrigin } from "./core.ts";
import { checkProcedures, WELL_KNOWN } from "./define.ts";
import { validJob } from "./job-scheduler.ts";
import { officialPlugins, pluginNames, unsupportedOn, type PluginCatalog } from "./plugins.ts";
import { ConfigError, localPath, migrateHostConfig, type Operator } from "./config-schema.ts";
import type { AllowedLogins } from "./gate.ts";

const validLimits = (p: { timeoutSeconds?: unknown; maxBodyBytes?: unknown }) =>
  (p.timeoutSeconds === undefined || (Number.isInteger(p.timeoutSeconds) && (p.timeoutSeconds as number) >= 0)) &&
  (p.maxBodyBytes === undefined || p.maxBodyBytes === "none" || (Number.isInteger(p.maxBodyBytes) && (p.maxBodyBytes as number) > 0));

function validProcedure(p: Procedure, reserved: readonly string[]) {
  return p && typeof p.module === "string" && typeof p.action === "string" &&
    (p.operatorOnly === undefined || typeof p.operatorOnly === "boolean") && validLimits(p) &&
    typeof p.summary === "string" && typeof p.path === "string" &&
    !p.path.startsWith(WELL_KNOWN) && !reserved.includes(p.path) &&
    (p.method === "GET" || p.method === "POST") && typeof p.handler === "function" &&
    typeof p.hx?.readOnly === "boolean" && typeof p.hx.scope === "string" &&
    p.response && typeof p.response === "object" && !Array.isArray(p.response) && !("transportOnly" in p);
}

/** A raw route's prefix: an absolute path without a trailing slash, query or fragment, outside the host's own paths. */
function validRoute(r: Route, reserved: readonly string[]) {
  return r && typeof r.prefix === "string" && /^\/[^?#\s]*[^/?#\s]$/.test(r.prefix) && !r.prefix.includes("//") &&
    r.prefix !== WELL_KNOWN && !r.prefix.startsWith(`${WELL_KNOWN}/`) && !reserved.includes(r.prefix) &&
    typeof r.handler === "function" && validLimits(r);
}

// Standalone hx has no node_modules. Supply the same SDK used by the built-ins.
// @hx/sdk is the package's old name, kept so plugins written against it still load.
const SDK_SPECIFIERS = ["@hx-exec/sdk", "@hx/sdk"];
let sdkRegistered = false;
export function provideSdk() {
  if (sdkRegistered) return;
  Bun.plugin({ name: "hx-sdk", setup(build) {
    for (const specifier of SDK_SPECIFIERS) {
      build.module(specifier, () => ({ loader: "object", exports: { ...sdk } }));
    }
  } });
  sdkRegistered = true;
}

/**
 * Append the named official plugins to `registry` (origin "plugin"). A plugin the registry already serves is
 * left alone. `settings[name]` is what the host supplies to that plugin. Throws on an unknown name, a plugin
 * this platform cannot run, or a collision.
 */
export function enablePlugins(registry: Procedure[], origins: Map<string, PluginOrigin>, names: readonly string[],
  options: { catalog?: PluginCatalog; settings?: Readonly<Record<string, unknown>>; platform?: string; operator?: Operator } = {}) {
  const catalog: PluginCatalog = options.catalog ?? officialPlugins;
  const served = new Set(registry.map(p => p.module));
  for (const name of names) {
    const plugin = Object.hasOwn(catalog, name) ? catalog[name] : undefined;
    if (!plugin) throw new Error(`unknown plugin "${name}"; official plugins: ${pluginNames(catalog).join(", ") || "none"}`);
    if (served.has(name)) continue;
    const unsupported = unsupportedOn(name, options.platform ?? process.platform, catalog);
    if (unsupported) throw new Error(`${unsupported}; remove it from "plugins"`);
    if (plugin.requiresSettings && options.settings?.[name] === undefined) {
      throw new Error(`plugin "${name}" has no defaults; give its settings in "settings": {"${name}": {...}}`);
    }
    let procedures: Procedure[];
    try { procedures = plugin.procedures(options.settings?.[name], options.operator ? { operator: options.operator } : {}); }
    catch (error) { throw new Error(`plugin "${name}" settings: ${(error as Error).message}`); }
    if (procedures.some(p => p.module !== name)) throw new Error(`plugin "${name}": serves another plugin`);
    registry.push(...procedures);
    origins.set(name, "plugin");
    try { checkProcedures(registry); }
    catch (error) { throw new Error(`plugin "${name}": ${(error as Error).message}`); }
  }
  return registry;
}

export interface LoadedConfig {
  /** Builtins, then enabled plugins, then local plugins. */
  procedures: Procedure[];
  /** Origin of every plugin that is not a builtin. */
  origins: Map<string, PluginOrigin>;
  /** Plugins this config names, including any the build already serves as builtins. */
  plugins: string[];
  /** Procedures added by local plugins. */
  local: number;
  /** Callers admitted besides the owner. */
  allowedLogins: AllowedLogins;
  /** Raw routes from local plugins, in file order. */
  routes: Route[];
  /** Background work from local plugins, in file order. */
  starts: PluginStart[];
  /** Scheduled jobs from local plugins, in file order. */
  jobs: PluginJob[];
  /** The account operator-only procedures run as. */
  operator?: Operator;
  /** Bind this IP address instead of the Tailscale address. */
  listen?: string;
  /** The schema version the file was written in (it is migrated in memory, never rewritten). */
  schemaVersion: number;
}

/**
 * Read a host config: official plugins by name and trusted local plugin files. A plugin the build already
 * serves as a builtin stays a builtin. `reserved` paths belong to the build and no plugin may take them.
 */
export async function loadHostConfig(file: string, builtins: Procedure[],
  options: { catalog?: PluginCatalog; settings?: Readonly<Record<string, unknown>>; reserved?: readonly string[]; platform?: string } = {}): Promise<LoadedConfig> {
  const catalog: PluginCatalog = options.catalog ?? officialPlugins;
  const reserved = options.reserved ?? [];
  const fail = (message: string) => new HxError(`host config ${file}: ${message}`, 2);
  if (!localPath(file)) throw fail("expected a local file");
  let source: string;
  try { source = await readFile(file, "utf8"); }
  catch { throw fail("cannot read file"); }
  let config;
  try { config = JSON.parse(source); }
  catch { throw fail("invalid JSON"); }
  let migrated;
  try { migrated = migrateHostConfig(config); }
  catch (error) { if (error instanceof ConfigError) throw fail(error.message); throw error; }
  const { plugins, modules, settings, allowedLogins, operator, listen } = migrated.config;
  const repeated = plugins.find((name, i) => plugins.indexOf(name) !== i);
  if (repeated !== undefined) throw fail(`plugin "${repeated}" is listed twice`);
  // Settings configure a plugin this config enables; anything else is a typo or a leftover.
  const unlisted = Object.keys(settings).find(name => !plugins.includes(name));
  if (unlisted !== undefined) throw fail(`settings for "${unlisted}", which is not in "plugins"`);

  const registry = [...builtins];
  const origins = new Map<string, PluginOrigin>();
  const check = (what: string) => {
    try { checkProcedures(registry); }
    catch (error) { throw fail(`${what}: ${(error as Error).message}`); }
  };
  const merged = { ...options.settings, ...settings };
  try { enablePlugins(registry, origins, plugins, { catalog, settings: merged, ...(operator ? { operator } : {}), ...(options.platform ? { platform: options.platform } : {}) }); }
  catch (error) { throw fail((error as Error).message); }

  if (modules.length) provideSdk();
  let local = 0;
  const routes: Route[] = [];
  const starts: PluginStart[] = [];
  const jobs: PluginJob[] = [];
  for (const entry of modules) {
    // Resolve to a regular file before import so a specifier can never select a package or URL.
    const path = resolve(dirname(file), entry);
    if (!(await stat(path).catch(() => undefined))?.isFile()) throw fail(`${entry}: expected a local file`);
    let exported: { procedures?: unknown; routes?: unknown; start?: unknown; jobs?: unknown };
    try { exported = await import(path); }
    catch { throw fail(`${entry}: import failed, check the plugin file's syntax and local dependencies`); }
    const procedures = exported.procedures ?? [];
    const pluginRoutes = exported.routes ?? [];
    if (!Array.isArray(procedures) || !procedures.every(p => validProcedure(p, reserved))) {
      throw fail(`${entry}: expected a named procedures export from defineModule`);
    }
    if (!Array.isArray(pluginRoutes) || !pluginRoutes.every(r => validRoute(r, reserved))) {
      throw fail(`${entry}: expected routes to be [{prefix: "/path", handler}] outside ${WELL_KNOWN}`);
    }
    if (exported.start !== undefined && typeof exported.start !== "function") throw fail(`${entry}: expected start to be a function`);
    const pluginJobs = exported.jobs ?? [];
    if (!Array.isArray(pluginJobs) || !pluginJobs.every(validJob)) {
      throw fail(`${entry}: expected jobs to be [{name, summary, schedule: "<five-field cron>", run}]`);
    }
    if (!procedures.length && !pluginRoutes.length && !pluginJobs.length) throw fail(`${entry}: expected a nonempty named procedures, routes or jobs export`);
    for (const job of pluginJobs as PluginJob[]) {
      if (jobs.some(j => j.name === job.name)) throw fail(`${entry}: job ${job.name} is declared twice`);
      jobs.push(job);
    }
    for (const route of pluginRoutes as Route[]) {
      if (routes.some(r => r.prefix === route.prefix)) throw fail(`${entry}: route ${route.prefix} is served twice`);
      routes.push(route);
    }
    if (exported.start) starts.push(exported.start as PluginStart);
    registry.push(...procedures);
    for (const p of procedures as Procedure[]) origins.set(p.module, "module");
    local += procedures.length;
    check(entry);
  }
  return { procedures: registry, origins, plugins, local, allowedLogins, routes, starts, jobs, ...(operator ? { operator } : {}), ...(listen ? { listen } : {}), schemaVersion: migrated.from };
}
