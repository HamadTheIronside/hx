// Public SSH login defaults: the client config file, else the account running hx. Never root implicitly.
import { readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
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
}

const validLogin = (user: unknown): user is string => typeof user === "string" && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*\$?$/.test(user);

export function configPath(deps: Deps): string {
  if (deps.env.HX_CONFIG) return deps.env.HX_CONFIG;
  return join(deps.env.XDG_CONFIG_HOME || join(deps.homedir, ".config"), "hx", "config.json");
}

/** Missing file: no defaults. Anything present must be valid; a typo never silently falls back. */
export async function readClientConfig(deps: Deps): Promise<ClientConfig> {
  const path = configPath(deps);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { logins: {}, update: DEFAULT_POLICY };
    throw new HxError(`cannot read ${path}: ${(e as Error).message}`);
  }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new HxError(`${path} is not valid JSON`); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new HxError(`${path} must contain a JSON object`);
  const { login, logins = {}, update, ...extra } = raw as Record<string, unknown>;
  if (Object.keys(extra).length) throw new HxError(`${path}: unknown key ${Object.keys(extra)[0]} (expected login, logins, update)`);
  if (login !== undefined && !validLogin(login)) throw new HxError(`${path}: login must be a user name`);
  if (!logins || typeof logins !== "object" || Array.isArray(logins)) throw new HxError(`${path}: logins must map node names to user names`);
  for (const [node, user] of Object.entries(logins)) {
    if (!validLogin(user)) throw new HxError(`${path}: logins.${node} must be a user name`);
  }
  return { ...(login === undefined ? {} : { login }), logins: logins as Record<string, string>, update: parseUpdatePolicy(update, path) };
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
