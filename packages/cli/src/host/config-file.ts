// The public host's config file: where it lives, what it names, and a validated, atomic rewrite.
import { chmod, chown, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { HxError } from "../discovery.ts";
import type { Deps } from "../types.ts";
import { loadHostConfig, type LoadedConfig } from "./config.ts";
import { ConfigError, migrateHostConfig, type Operator } from "./config-schema.ts";
import type { AllowedLogins } from "./gate.ts";
import type { PluginCatalog } from "./plugins.ts";

export const SYSTEM_HOST_CONFIG = "/etc/hx/host.json";

/** What `hx host` reads without --config, and `hx plugin` edits: per account, system-wide for root. */
export function hostConfigPath(deps: Pick<Deps, "env" | "homedir" | "isRoot">): string {
  if (deps.isRoot) return SYSTEM_HOST_CONFIG;
  return join(deps.env.XDG_CONFIG_HOME || join(deps.homedir, ".config"), "hx", "host.json");
}

/** The file's own keys; `schemaVersion`, `allowedLogins`, `operator` and `listen` are kept as written, so a rewrite keeps its version. */
export interface HostConfigFile { schemaVersion?: number; plugins: string[]; modules?: string[]; settings?: Record<string, unknown>; allowedLogins?: AllowedLogins; operator?: Operator; listen?: string }

/** The file as written (no plugin is imported); undefined when there is none. */
export async function readHostConfigFile(path: string): Promise<HostConfigFile | undefined> {
  let text: string;
  try { text = await readFile(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new HxError(`host config ${path}: cannot read file`, 2);
  }
  let raw;
  try { raw = JSON.parse(text); }
  catch { throw new HxError(`host config ${path}: invalid JSON`, 2); }
  // An empty object is a file with nothing enabled yet; anything else must pass the schema check.
  const empty = !!raw && typeof raw === "object" && !Array.isArray(raw) && !Object.keys(raw).length;
  if (!empty) {
    try { migrateHostConfig(raw); }
    catch (error) { if (error instanceof ConfigError) throw new HxError(`host config ${path}: ${error.message}`, 2); throw error; }
  }
  return { ...(raw.schemaVersion !== undefined ? { schemaVersion: raw.schemaVersion } : {}), plugins: raw.plugins ?? [],
    ...(raw.modules ? { modules: raw.modules } : {}), ...(raw.settings ? { settings: raw.settings } : {}),
    ...(raw.allowedLogins ? { allowedLogins: raw.allowedLogins } : {}), ...(raw.operator ? { operator: raw.operator } : {}),
    ...(raw.listen ? { listen: raw.listen } : {}) };
}

/** Everything `hx host --check-config` checks for the public host. */
export async function loadPublicConfig(path: string,
  options: { catalog?: PluginCatalog; settings?: Readonly<Record<string, unknown>>; platform?: string } = {}): Promise<LoadedConfig> {
  const loaded = await loadHostConfig(path, [], options);
  const operatorOnly = loaded.procedures.find(p => p.operatorOnly);
  if (operatorOnly && !loaded.operator) {
    throw new HxError(`host config ${path}: ${operatorOnly.module}.${operatorOnly.action} is operator-only; name the account it runs as in "operator"`, 2);
  }
  return loaded;
}

/**
 * Validate `next` beside the target (plugin paths resolve from there), then rename it into place. A rejected
 * config leaves the old file untouched. Symlinks are refused: whatever manages one owns its content.
 */
export async function writeHostConfigFile(path: string, next: HostConfigFile, deps: Pick<Deps, "isRoot" | "now"> & Partial<Pick<Deps, "platform">>, catalog?: PluginCatalog) {
  const current = await lstat(path).catch(() => undefined);
  if (current && !current.isFile()) throw new HxError(`host config ${path}: not a regular file; edit its target`, 2);
  const staged = join(dirname(path), `.${basename(path)}.${process.pid}.${deps.now()}.tmp`);
  const unwritable = (error: unknown) => new HxError(`host config ${path}: cannot write (${(error as NodeJS.ErrnoException).code ?? "error"})`, 1);
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(staged, JSON.stringify(next, null, 2) + "\n", { flag: "wx" });
  } catch (error) { throw unwritable(error); }
  try {
    try { await loadPublicConfig(staged, { ...(catalog ? { catalog } : {}), ...(deps.platform ? { platform: deps.platform } : {}) }); }
    catch (error) { throw new HxError((error as Error).message.replaceAll(staged, path), 2); }
    try {
      if (current) {
        await chmod(staged, current.mode & 0o777);
        if (deps.isRoot) await chown(staged, current.uid, current.gid);
      }
      await rename(staged, path);
    } catch (error) { throw unwritable(error); }
  } finally {
    await rm(staged, { force: true });
  }
}
