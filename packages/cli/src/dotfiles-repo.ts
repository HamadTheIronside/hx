// Where a chezmoi dotfiles repository lives: GitHub owner/repo, any git URL, or a local path.
import { isAbsolute, resolve } from "node:path";
import { HxError } from "./tailnet-inventory.ts";

export interface DotfilesRepo {
  /** What the user typed, normalised: owner/repo, the URL, or the absolute path. Saved in the client config. */
  spec: string;
  /** What `git clone` receives. */
  url: string;
  /** owner/repo when the repository is on GitHub. */
  github?: string;
  /** Cloning with gh is possible: an https GitHub address. */
  https: boolean;
}

export const REPO_FORMS = "owner/repo, a git URL (https://, ssh://, git@host:path, file://) or a local path";
const NAME = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/;
const GITHUB = /^(https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9][\w.-]*\/[\w.-]+?)(?:\.git)?\/?$/i;
const URL = /^(?:https?|ssh|git|file):\/\/\S+$/;
const SCP = /^[\w.-]+@[\w.-]+:\S+$/;

/** Parse a repository given on the command line, in the environment, at the prompt or in a config file. */
export function parseRepo(raw: string, home: string, cwd = process.cwd()): DotfilesRepo {
  const spec = raw.trim();
  const named = NAME.test(spec) && !/\/\.\.?$/.test(spec) ? spec : undefined;
  if (named) return { spec: named, url: `https://github.com/${named}`, github: named, https: true };
  const hub = GITHUB.exec(spec);
  if (hub) {
    const https = hub[1]!.toLowerCase().startsWith("https");
    return { spec, url: https ? `https://github.com/${hub[2]}` : spec, github: hub[2]!, https };
  }
  if (URL.test(spec) || SCP.test(spec)) return { spec, url: spec, https: false };
  if (spec === "~" || spec.startsWith("~/") || spec.startsWith("./") || spec.startsWith("../") || isAbsolute(spec)) {
    const path = spec === "~" || spec.startsWith("~/") ? resolve(home, spec.slice(2)) : resolve(cwd, spec);
    return { spec: path, url: path, https: false };
  }
  throw new HxError(`not a dotfiles repository: ${JSON.stringify(raw)}; use ${REPO_FORMS}`, 2);
}

const plain = (url: string) => url.trim().replace(/\/+$/, "").replace(/\.git$/, "");

/** Whether a checkout's origin URL points at `repo`. GitHub accepts its https and SSH spellings, case-insensitively. */
export function sameOrigin(repo: DotfilesRepo, origin: string): boolean {
  const actual = plain(origin);
  if (repo.github) {
    const name = repo.github.toLowerCase();
    return [`https://github.com/${name}`, `git@github.com:${name}`, `ssh://git@github.com/${name}`].includes(actual.toLowerCase());
  }
  const expected = plain(repo.url);
  return actual === expected || (expected.startsWith("/") && actual === `file://${expected}`);
}
