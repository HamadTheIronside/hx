// Public SSH login defaults: the client config file, else the account running hx. Never root implicitly.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseRepo } from "../dotfiles-repo.ts";
import { HxError } from "../tailnet-inventory.ts";
import type { Deps } from "../types.ts";
import { DEFAULT_POLICY, parseUpdatePolicy, type UpdatePolicy } from "../update-channel/policy.ts";

export interface ClientConfig {
  /** Login for every node without its own entry. */
  login?: string;
  /** Per-node logins keyed by Tailscale host name. */
  logins: Record<string, string>;
  /** `hx update` channel and opt-in automatic updates. */
  update: UpdatePolicy;
  /** `hx init --environment` and `hx me`: the chezmoi dotfiles repository. */
  environment?: { repo?: string };
  /** Your own commands: name -> absolute path of the file that exports it. */
  commands: Record<string, string>;
  /** Plugin -> the node that answers when no @node is given. */
  prefer: Record<string, string>;
}

const validLogin = (user: unknown): user is string => typeof user === "string" && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*\$?$/.test(user);

export function configPath(deps: Deps): string {
  if (deps.env.HX_CONFIG) return deps.env.HX_CONFIG;
  return join(deps.env.XDG_CONFIG_HOME || join(deps.homedir, ".config"), "hx", "config.json");
}

/** Your config, with the shared file's `commands` and `prefer` underneath it (your entries win). */
export async function readClientConfig(deps: Deps): Promise<ClientConfig> {
  const path = configPath(deps);
  const own = await readConfigFile(path, deps);
  if (!deps.sharedConfig || deps.sharedConfig === path) return own;
  const shared = await readConfigFile(deps.sharedConfig, deps, true);
  return { ...own, commands: { ...shared.commands, ...own.commands }, prefer: { ...shared.prefer, ...own.prefer } };
}

/** Missing file: no defaults. Anything present must be valid; a typo never silently falls back. */
async function readConfigFile(path: string, deps: Deps, shared = false): Promise<ClientConfig> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // Root may keep the shared file to itself (it also holds the update timer's policy).
    if (code === "ENOENT" || shared && code === "EACCES") return { logins: {}, update: DEFAULT_POLICY, commands: {}, prefer: {} };
    throw new HxError(`cannot read ${path}: ${(e as Error).message}`);
  }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new HxError(`${path} is not valid JSON`); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new HxError(`${path} must contain a JSON object`);
  const { login, logins = {}, update, environment, commands, prefer, ...extra } = raw as Record<string, unknown>;
  if (Object.keys(extra).length) throw new HxError(`${path}: unknown key ${Object.keys(extra)[0]} (expected login, logins, update, environment, commands, prefer)`);
  if (login !== undefined && !validLogin(login)) throw new HxError(`${path}: login must be a user name`);
  if (!logins || typeof logins !== "object" || Array.isArray(logins)) throw new HxError(`${path}: logins must map node names to user names`);
  for (const [node, user] of Object.entries(logins)) {
    if (!validLogin(user)) throw new HxError(`${path}: logins.${node} must be a user name`);
  }
  const files = names(commands, path, "commands", /^[a-z][a-z0-9-]*$/, "command names to files");
  return { ...(login === undefined ? {} : { login }), logins: logins as Record<string, string>, update: parseUpdatePolicy(update, path),
    commands: Object.fromEntries(Object.entries(files).map(([name, file]) => [name, resolve(dirname(path), file)])),
    prefer: names(prefer, path, "prefer", /^[a-z][a-z0-9]*$/, "plugin names to node names"),
    ...(environment === undefined ? {} : { environment: parseEnvironment(environment, path, deps) }) };
}

function names(value: unknown, path: string, key: string, pattern: RegExp, what: string): Record<string, string> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.entries(value).every(([name, to]) => pattern.test(name) && typeof to === "string" && to)) {
    throw new HxError(`${path}: ${key} must map ${what}`);
  }
  return value as Record<string, string>;
}

function parseEnvironment(value: unknown, path: string, deps: Deps): { repo?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HxError(`${path}: environment must be an object like {"repo": "owner/dotfiles"}`);
  const { repo, ...extra } = value as Record<string, unknown>;
  if (Object.keys(extra).length) throw new HxError(`${path}: unknown key environment.${Object.keys(extra)[0]} (expected repo)`);
  if (repo === undefined) return {};
  if (typeof repo !== "string") throw new HxError(`${path}: environment.repo must be a string`);
  try { parseRepo(repo, deps.homedir); } catch (e) { throw new HxError(`${path}: environment.repo: ${(e as Error).message}`); }
  return { repo };
}

/** Set environment.repo, keeping every other key of the file as it is. Written to a temporary file, then renamed. */
export async function saveEnvironmentRepo(deps: Deps, repo: string): Promise<string> {
  await readClientConfig(deps);
  const path = configPath(deps);
  let raw: Record<string, unknown> = {};
  try { raw = JSON.parse(await readFile(path, "utf8")); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  raw.environment = { ...(raw.environment as object | undefined), repo };
  await mkdir(dirname(path), { recursive: true });
  const staged = `${path}.${process.pid}.tmp`;
  await writeFile(staged, JSON.stringify(raw, null, 2) + "\n");
  await rename(staged, path);
  return path;
}

/** The account running hx, as SSH would default to it. */
export function currentUser(deps: Deps): string {
  const name = deps.env.USER || deps.env.LOGNAME || (() => { try { return userInfo().username; } catch { return ""; } })();
  if (!validLogin(name)) throw new HxError("cannot determine your user name; set login in " + configPath(deps), 2);
  return name;
}

export function loginResolver(config: ClientConfig, deps: Deps): (node: string) => string {
  return (node) => {
    const entry = Object.entries(config.logins).find(([name]) => name.toLowerCase() === node.toLowerCase());
    return entry?.[1] ?? config.login ?? currentUser(deps);
  };
}
