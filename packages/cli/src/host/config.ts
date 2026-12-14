import { defineModule, defineProcedure, type Procedure } from "@hx-exec/sdk";
import { readFile, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { HxError } from "../discovery.ts";
import type { ModuleOrigin } from "./core.ts";
import { checkProcedures, WELL_KNOWN } from "./define.ts";
import { officialPlugins, pluginNames, type PluginCatalog } from "./plugins.ts";

export function hostOptions(args: string[]) {
  let config: string | undefined;
  let check = false;
  const usage = () => new HxError("usage: hx host --config <file> [--check-config]", 2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--check-config" && !check) check = true;
    else if (args[i] === "--config" && !config) {
      config = args[++i];
      if (!config || config.startsWith("-")) throw usage();
    } else throw usage();
  }
  if (!config) throw usage();
  return { config, check };
}

function localPath(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && !/^(?:[\w+.-]+:|\/\/)/.test(value.trim()) && !value.includes("\0");
}

function validProcedure(p: Procedure, reserved: readonly string[]) {
  return p && typeof p.module === "string" && typeof p.action === "string" &&
    (p.operatorOnly === undefined || typeof p.operatorOnly === "boolean") &&
    typeof p.summary === "string" && typeof p.path === "string" &&
    !p.path.startsWith(WELL_KNOWN) && !reserved.includes(p.path) &&
    (p.method === "GET" || p.method === "POST") && typeof p.handler === "function" &&
    typeof p.hx?.readOnly === "boolean" && typeof p.hx.scope === "string" &&
    p.response && typeof p.response === "object" && !Array.isArray(p.response) && !("transportOnly" in p);
}

// Standalone hx has no node_modules. Supply the same SDK used by the built-ins.
// @hx/sdk is the package's old name, kept so modules written against it still load.
const SDK_SPECIFIERS = ["@hx-exec/sdk", "@hx/sdk"];
let sdkRegistered = false;
function provideSdk() {
  if (sdkRegistered) return;
  Bun.plugin({ name: "hx-sdk", setup(build) {
    for (const specifier of SDK_SPECIFIERS) {
      build.module(specifier, () => ({ loader: "object", exports: { defineModule, defineProcedure } }));
    }
  } });
  sdkRegistered = true;
}

/**
 * Append the named official plugins to `registry` (origin "plugin"). A module the registry already serves is
 * left alone. `settings[name]` is what the host supplies to that plugin. Throws on an unknown name or a collision.
 */
export function enablePlugins(registry: Procedure[], origins: Map<string, ModuleOrigin>, names: readonly string[],
  options: { catalog?: PluginCatalog; settings?: Readonly<Record<string, unknown>> } = {}) {
  const catalog: PluginCatalog = options.catalog ?? officialPlugins;
  const served = new Set(registry.map(p => p.module));
  for (const name of names) {
    const plugin = Object.hasOwn(catalog, name) ? catalog[name] : undefined;
    if (!plugin) throw new Error(`unknown plugin "${name}"; official plugins: ${pluginNames(catalog).join(", ") || "none"}`);
    if (served.has(name)) continue;
    let procedures: Procedure[];
    try { procedures = plugin.procedures(options.settings?.[name]); }
    catch (error) { throw new Error(`plugin "${name}" settings: ${(error as Error).message}`); }
    if (procedures.some(p => p.module !== name)) throw new Error(`plugin "${name}": serves another module`);
    registry.push(...procedures);
    origins.set(name, "plugin");
    try { checkProcedures(registry); }
    catch (error) { throw new Error(`plugin "${name}": ${(error as Error).message}`); }
  }
  return registry;
}

const SHAPE = '{"plugins": ["disk"], "modules": ["./module.ts"], "settings": {"<plugin>": {...}}} (all optional; modules are local file paths only; settings only for listed plugins)';

export interface LoadedConfig {
  /** Builtins, then enabled plugins, then local modules. */
  procedures: Procedure[];
  /** Origin of every module that is not a builtin. */
  origins: Map<string, ModuleOrigin>;
  /** Plugins this config names, including any the build already serves as builtins. */
  plugins: string[];
  /** Procedures added by local modules. */
  local: number;
}

/**
 * Read a host config: official plugins by name and trusted local module files. A plugin the build already
 * serves as a builtin stays a builtin. `reserved` paths belong to the build and no module may take them.
 */
export async function loadHostConfig(file: string, builtins: Procedure[],
  options: { catalog?: PluginCatalog; settings?: Readonly<Record<string, unknown>>; reserved?: readonly string[] } = {}): Promise<LoadedConfig> {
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
  const keys = config && typeof config === "object" && !Array.isArray(config) ? Object.keys(config) : [];
  const plugins: unknown = config?.plugins ?? [];
  const modules: unknown = config?.modules ?? [];
  const settings: unknown = config?.settings ?? {};
  if (!keys.length || keys.some(key => key !== "plugins" && key !== "modules" && key !== "settings") ||
      !Array.isArray(plugins) || !Array.isArray(modules) || !modules.every(localPath) ||
      !plugins.every(name => typeof name === "string") ||
      !settings || typeof settings !== "object" || Array.isArray(settings)) {
    throw fail(`expected ${SHAPE}`);
  }
  const repeated = plugins.find((name, i) => plugins.indexOf(name) !== i);
  if (repeated !== undefined) throw fail(`plugin "${repeated}" is listed twice`);
  // Settings configure a plugin this config enables; anything else is a typo or a leftover.
  const unlisted = Object.keys(settings).find(name => !plugins.includes(name));
  if (unlisted !== undefined) throw fail(`settings for "${unlisted}", which is not in "plugins"`);

  const registry = [...builtins];
  const origins = new Map<string, ModuleOrigin>();
  const check = (what: string) => {
    try { checkProcedures(registry); }
    catch (error) { throw fail(`${what}: ${(error as Error).message}`); }
  };
  const merged = { ...options.settings, ...settings as Record<string, unknown> };
  try { enablePlugins(registry, origins, plugins as string[], { catalog, settings: merged }); }
  catch (error) { throw fail((error as Error).message); }

  if (modules.length) provideSdk();
  let local = 0;
  for (const entry of modules) {
    // Resolve to a regular file before import so a specifier can never select a package or URL.
    const path = resolve(dirname(file), entry);
    if (!(await stat(path).catch(() => undefined))?.isFile()) throw fail(`${entry}: expected a local file`);
    let procedures;
    try { ({ procedures } = await import(path)); }
    catch { throw fail(`${entry}: import failed, check module syntax and local dependencies`); }
    if (!Array.isArray(procedures) || !procedures.length || !procedures.every(p => validProcedure(p, reserved))) {
      throw fail(`${entry}: expected a nonempty named procedures export from defineModule`);
    }
    registry.push(...procedures);
    for (const p of procedures as Procedure[]) origins.set(p.module, "module");
    local += procedures.length;
    check(entry);
  }
  return { procedures: registry, origins, plugins: plugins as string[], local };
}
