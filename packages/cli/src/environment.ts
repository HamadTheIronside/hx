// Personal environment: a chezmoi dotfiles repository, cloned, its declared packages installed and applied.
// Shared by the public client and the fleet build. The fleet adds its site repository and per-node profiles through
// EnvSite; nothing here reads site configuration.
import { join } from "node:path";
import { parseRepo, REPO_FORMS, sameOrigin, type DotfilesRepo } from "./dotfiles-repo.ts";
import { detectPlatform, type Platform } from "./init.ts";
import { configPath, readClientConfig, saveEnvironmentRepo } from "./public/login.ts";
import { shQuote } from "./remote.ts";
import { HxError } from "./tailnet-inventory.ts";
import type { Deps } from "./types.ts";

export const ME_ACTIONS = ["apply", "diff", "update", "status"] as const;
export type MeAction = typeof ME_ACTIONS[number];
export const profiles = ["base", "dev", "server"] as const;
export type Profile = typeof profiles[number];
export interface MeRequest { action: MeAction; dry: boolean; profile?: Profile | undefined; repo?: string | undefined }

/** What a fleet build adds: its own repository (lowest precedence) and this node's profile. */
export interface EnvSite {
  repo?: string | undefined;
  profile?: (deps: Deps) => Promise<Profile | undefined>;
}

export const DOTFILES_ENV = "HX_DOTFILES_REPO";
export interface Resolved { repo: DotfilesRepo; from: string }

/** --dotfiles, then HX_DOTFILES_REPO, then environment.repo in the client config, then the site. */
export async function resolveRepo(deps: Deps, flag: string | undefined, site: EnvSite = {}): Promise<Resolved | undefined> {
  if (flag !== undefined) return { repo: parseRepo(flag, deps.homedir), from: "--dotfiles" };
  const env = deps.env[DOTFILES_ENV];
  if (env) return { repo: parseRepo(env, deps.homedir), from: DOTFILES_ENV };
  const configured = (await readClientConfig(deps)).environment?.repo;
  if (configured) return { repo: parseRepo(configured, deps.homedir), from: configPath(deps) };
  if (site.repo) return { repo: parseRepo(site.repo, deps.homedir), from: "site config" };
  return undefined;
}

const noRepo = (deps: Deps) =>
  `no dotfiles repository configured: run hx init --environment, pass --dotfiles <repo>, set ${DOTFILES_ENV}, or set environment.repo in ${configPath(deps)}`;

export const ME_FLAGS = "[--profile base|dev|server] [--dotfiles <repo>] [--dry-run]";

/** `me` arguments after the action. `selected`: a remote run, where only --dry-run applies. */
export function parseMeArgs(args: string[], selected: boolean, usage: string): MeRequest {
  const [action, ...flags] = args;
  let profile: Profile | undefined;
  let repo: string | undefined;
  let dry = false;
  if (!ME_ACTIONS.includes(action as MeAction)) throw new HxError(usage, 2);
  while (flags.length) {
    const flag = flags.shift()!;
    const value = (name: string) => flag === name ? flags.shift() : flag.startsWith(`${name}=`) ? flag.slice(name.length + 1) : undefined;
    if (flag === "--dry-run" && !dry) dry = true;
    else if ((flag === "--profile" || flag.startsWith("--profile=")) && !selected && !profile) {
      const v = value("--profile");
      if (!profiles.includes(v as Profile)) throw new HxError(usage, 2);
      profile = v as Profile;
    } else if ((flag === "--dotfiles" || flag.startsWith("--dotfiles=")) && !selected && repo === undefined) {
      repo = value("--dotfiles");
      if (!repo || repo.startsWith("-")) throw new HxError(usage, 2);
    } else throw new HxError(usage, 2);
  }
  if (dry && action !== "apply") throw new HxError("--dry-run is only for me apply; use me diff to preview", 2);
  return { action: action as MeAction, dry, profile, repo };
}

const localBin = (deps: Deps, bin: string) => join(deps.homedir, ".local", "bin", bin);
export const source = (deps: Deps) => join(deps.env.XDG_DATA_HOME || join(deps.homedir, ".local", "share"), "chezmoi");
const dataFile = (deps: Deps) => join(source(deps), ".chezmoidata.toml");
const ok = async (deps: Deps, argv: string[]) => (await deps.exec(argv)).code === 0;
const git = (deps: Deps, ...args: string[]) => ["git", "-C", source(deps), ...args];
const hasSource = async (deps: Deps) => ok(deps, ["test", "-e", join(source(deps), ".git")]);

async function checkOrigin(deps: Deps, { repo, from }: Resolved) {
  const r = await deps.exec(git(deps, "remote", "get-url", "origin"));
  if (r.code || !sameOrigin(repo, r.stdout)) {
    throw new HxError(`chezmoi source is not the dotfiles repository configured in hx: ${source(deps)} ${r.code ? "has no origin" : `tracks ${r.stdout.trim()}`}, ` +
      `expected ${repo.spec} (from ${from}); move it aside or point hx at it with --dotfiles`);
  }
}

async function chezmoiBin(deps: Deps) {
  return await ok(deps, ["chezmoi", "--version"]) ? "chezmoi" : localBin(deps, "chezmoi");
}

export const packageName = /^[a-z0-9][a-z0-9+.@-]*$/;
const commandNames = /^[a-z0-9][a-z0-9-]*(\|[a-z0-9][a-z0-9-]*)*$/;
export const io = (deps: Deps) => ({ stdin: "ignore" as const, onStdout: deps.out, onStderr: deps.err });
export const mePlatform = (deps: Deps) => detectPlatform(deps, async () => (await deps.exec(["cat", "/etc/os-release"])).stdout);

/** The checkout exists and tracks the configured repository. */
export async function checkSource(deps: Deps, flag: string | undefined, site: EnvSite): Promise<Resolved> {
  if (!await hasSource(deps)) throw new HxError("dotfiles not initialized; run hx init --environment as this user");
  const resolved = await resolveRepo(deps, flag, site);
  if (!resolved) throw new HxError(noRepo(deps));
  await checkOrigin(deps, resolved);
  return resolved;
}

export async function pullSource(deps: Deps) {
  const code = await deps.spawn(git(deps, "pull", "--ff-only"), { stdin: "ignore", onStdout: deps.err, onStderr: deps.err });
  if (code) throw new HxError(`dotfiles fast-forward failed (exit ${code}); check access to the repository and that ${source(deps)} has no local commits`);
}

export async function accountShell(deps: Deps, user: string) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_.-]*[$]?$/.test(user)) throw new HxError("invalid personal account");
  if (deps.platform === "darwin") {
    const r = await deps.exec(["dscl", ".", "-read", `/Users/${user}`, "UserShell"]);
    const shell = /^UserShell:\s*(\/\S+)\s*$/m.exec(r.stdout)?.[1];
    if (r.code || !shell) throw new HxError(`cannot find a login shell for ${user}`);
    return shell;
  }
  const r = await deps.exec(["getent", "passwd", user]);
  const [name, , uid, , , , shell] = r.stdout.trimEnd().split(":");
  if (r.code || name !== user || !uid || !/^[1-9]\d*$/.test(uid) || !shell?.startsWith("/") || shell.includes("\n")) {
    throw new HxError(`cannot find a non-root login account and shell for ${user}`);
  }
  return shell;
}

// Probe executable paths, not aliases or functions. An interactive login starts both login and
// interactive startup files (e.g. .zshrc on Zsh). Frame results to ignore startup chatter.
const probeMarker = "\0hx-me-inventory\0";
const probeTools = `printf '\\000hx-me-inventory\\000%s\\000%s\\000' "$PATH" "\${HOMEBREW_PREFIX:-}"
set -f
for alternatives do
  names=$(printf '%s' "$alternatives" | tr '|' ' ')
  for name in $names; do
    candidate=$(command -v "$name") || continue
    case $candidate in /*) [ -x "$candidate" ] && [ -f "$candidate" ] && { printf '%s\\n' "$candidate"; break; } ;; esac
  done
  printf '\\t'
  oldifs=$IFS
  dirs=$PATH:$HOME/.local/bin:/home/linuxbrew/.linuxbrew/bin:/opt/homebrew/bin
  IFS=:
  for dir in $dirs; do
    case $dir in /*) ;; *) continue ;; esac
    IFS=$oldifs
    for name in $names; do
      candidate=$dir/$name
      [ ! -x "$candidate" ] || [ ! -f "$candidate" ] || printf '%s\\n' "$candidate"
    done
    IFS=:
  done
  IFS=$oldifs
  printf '\\000'
done
omz="$HOME/.oh-my-zsh/oh-my-zsh.sh"
[ -r "$omz" ] || omz=
printf '%s\\000' "$omz"`;

/** A package manager hx installs declared packages with: dnf, apt or Homebrew. */
export type Family = "fedora" | "debian" | "macos";
export const packageFamily = (platform: Platform): Family | undefined =>
  platform.family === "fedora" || platform.family === "debian" || platform.family === "macos" ? platform.family : undefined;
const managerName: Record<Family, string> = { fedora: "dnf", debian: "apt", macos: "brew" };
type Rule = { name: string; command: string; pkg?: string; repo?: string; sha?: string; version?: string; strict?: boolean };
type Tool = Rule & { path: string; candidates: string[]; conforming: string[] };
export type Package = { pkg: string; repo?: string };
const vendorDocker = "docker-ce-stable";
export const isVendor = (family: string, pkg: string, repo: unknown) => family === "fedora" && pkg === "docker-ce-cli" && repo === vendorDocker;
/** Files macOS itself ships; they cannot be removed, so they never count as duplicates. */
const appleSystem = (deps: Deps, path: string) => deps.platform === "darwin" && /^\/(?:usr\/)?s?bin\//.test(path);

/** The tools .chezmoidata.toml declares for this OS and profile. Other keys in the file are chezmoi's, not hx's. */
export function toolRules(text: string, family: Family, profile: Profile, os: string, arch: string): Rule[] {
  const section = (value: unknown): Record<string, unknown> => {
    if (value === undefined) return {};
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  };
  const data = section(Bun.TOML.parse(text));
  const tiers = ["base", ...(profile === "server" ? [] : ["common"]), ...(profile === "dev" ? ["dev"] : [])];
  if (data.sources === undefined) {
    // Existing checkouts can report legacy inventory before `me update` loads the source map.
    const groups = section(section(data.packages)[family]);
    if (typeof groups.base !== "object") return [];
    const old = tiers.flatMap((group) => Object.entries(section(groups[group])).map(([command, pkg]) => {
      if (!commandNames.test(command) || typeof pkg !== "string" || !packageName.test(pkg)) throw new Error();
      return { name: command.split("|")[0]!, command, pkg };
    }));
    return [...old, ...(profile === "dev" ? ["uv", "uvx", "docker"].map((name) => ({ name, command: name })) : [])];
  }
  const sources = section(data.sources);
  const combined = { ...section(sources.shared), ...section(sources[family]) };
  return Object.entries(combined).flatMap<Rule>(([name, value]) => {
    const rule = section(value);
    const command = rule.command ?? name;
    if (!packageName.test(name) || typeof command !== "string" || !packageName.test(command) || typeof rule.tier !== "string" || !["base", "common", "dev"].includes(rule.tier)) throw new Error();
    if (!tiers.includes(rule.tier)) return [];
    if (rule.source === "pinned-binary") {
      if (typeof rule.release !== "string") throw new Error();
      const release = section(section(data.releases)[rule.release]);
      // A pinned build is per OS and architecture; macOS needs its own `darwin-<arch>` entry.
      const build = release[`${os}-${arch}`] ?? (os === "linux" ? release[arch] : undefined);
      if (!build) return [];
      const sha = section(section(section(build).files)[command]).sha256;
      if (typeof sha !== "string" || typeof release.version !== "string") throw new Error();
      if (!/^[a-f0-9]{64}$/.test(sha) || !/^[0-9][0-9a-z.-]+$/.test(release.version)) throw new Error();
      return [{ name, command, sha, version: release.version, strict: true }];
    }
    if (typeof rule.package !== "string" || !packageName.test(rule.package)) throw new Error();
    if (rule.source === "system" && rule.repo === undefined) return [{ name, command, pkg: rule.package, strict: true }];
    if (rule.source === "vendor-repo" && typeof rule.repo === "string" && isVendor(family, rule.package, rule.repo)) return [{ name, command, pkg: rule.package, repo: rule.repo, strict: true }];
    throw new Error();
  });
}

/** Whether the data file has an hx tool map at all, whatever the OS. */
async function declaresTools(deps: Deps) {
  if (!await ok(deps, ["test", "-f", dataFile(deps)])) return false;
  const r = await deps.exec(["cat", dataFile(deps)]);
  try { return !r.code && (Bun.TOML.parse(r.stdout) as { sources?: unknown }).sources !== undefined; } catch { return false; }
}

/** The declared tools and where the login shell finds them; undefined when nothing is declared for this OS. */
export async function inventory(deps: Deps, family: Family, profile: Profile) {
  if (!await ok(deps, ["test", "-f", dataFile(deps)])) return undefined;
  const r = await deps.exec(["cat", dataFile(deps)]);
  let entries: Rule[];
  try {
    if (r.code) throw new Error();
    entries = toolRules(r.stdout, family, profile, deps.platform, deps.arch);
  } catch {
    throw new HxError(`invalid ${family} tool source map in .chezmoidata.toml`);
  }
  if (!entries.length) return undefined;
  const user = (await deps.exec(["id", "-un"])).stdout.trim();
  const shell = await accountShell(deps, user);
  const probe = ["/bin/sh", "-c", probeTools, "hx-me", ...entries.map(({ command }) => command)];
  // Neither an SSH default PATH nor the invoking agent's injected toolchain is the login PATH.
  const result = await deps.exec(["env", "-i", `HOME=${deps.homedir}`, `USER=${user}`, `LOGNAME=${user}`, `SHELL=${shell}`,
    "TERM=dumb", "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", shell, "-ilc", `exec ${probe.map(shQuote).join(" ")}`]);
  const offset = result.stdout.lastIndexOf(probeMarker);
  const [path, brew, ...fields] = result.stdout.slice(offset + probeMarker.length).split("\0");
  if (result.code || offset < 0 || !path || fields.length !== entries.length + 2 || fields.at(-1) !== "") {
    throw new HxError(`could not inspect ${user}'s login shell (${shell}, exit ${result.code})`);
  }
  const tools: Tool[] = await Promise.all(entries.map(async (rule, i) => {
    const [active = "", all = ""] = fields[i]!.split("\t");
    const path = active.trimEnd();
    const byFile = new Map<string, string>();
    for (const candidate of new Set([path, ...all.split("\n")].filter((s) => s.startsWith("/")))) {
      const real = await deps.exec(["readlink", "-f", "--", candidate]);
      const key = !real.code && real.stdout.trim() || candidate;
      if (!byFile.has(key)) byFile.set(key, candidate);
    }
    const candidates = [...byFile.values()];
    const conforming = !rule.strict ? (path ? [path] : []) : (await Promise.all(candidates.map(async (p) => {
      if (rule.pkg) {
        if (!(await packageOwner(deps, family, p)).includes(rule.pkg)) return undefined;
        if (rule.repo) {
          const installed = await deps.exec(["dnf", "-q", "repoquery", "--installed", "--queryformat", "%{from_repo}", rule.pkg]);
          if (installed.code || installed.stdout.trim() !== rule.repo) return undefined;
        }
        return p;
      }
      if (rule.sha && p === localBin(deps, rule.command)) {
        const digest = await deps.exec([...(deps.platform === "darwin" ? ["shasum", "-a", "256"] : ["sha256sum"]), "--", p]);
        if (!digest.code && digest.stdout.startsWith(`${rule.sha} `)) return p;
      }
    }))).filter((p): p is string => !!p);
    return { ...rule, path, candidates, conforming };
  }));
  const omz = fields[entries.length]!;
  // Reported for Zsh setups only; a repository without Zsh has no reason to have it.
  if (omz || entries.some(({ command }) => command === "zsh")) {
    tools.push({ name: "Oh My Zsh", command: "oh-my-zsh", path: omz, candidates: omz ? [omz] : [], conforming: omz ? [omz] : [] });
  }
  const missing = [...new Map(tools.flatMap(({ pkg, repo, conforming }) => pkg && !conforming.length ? [[pkg, { pkg, repo }] as const] : [])).values()];
  return { path, brew, shell, tools, missing };
}

async function packageOwner(deps: Deps, family: Family, path: string): Promise<string[]> {
  if (family === "macos") {
    // Homebrew links bin/<tool> to Cellar/<formula>/<version>/...
    const real = await deps.exec(["readlink", "-f", "--", path]);
    const formula = /\/Cellar\/([^/]+)\//.exec(real.code ? path : real.stdout.trim())?.[1];
    return formula ? [formula] : [];
  }
  if (family === "fedora") {
    const r = await deps.exec(["rpm", "-qf", "--qf", "%{NAME}\\n", "--", path]);
    return r.code ? [] : r.stdout.trim().split("\n").filter(Boolean);
  }
  const query = (file: string) => deps.exec(["dpkg-query", "-S", "--", file]);
  let r = await query(path);
  // Merged /usr may resolve a tool at /usr/bin although dpkg registered it in /bin.
  const alternate = path.startsWith("/usr/") ? path.slice(4) : `/usr${path}`;
  if (r.code && /^\/(?:usr\/)?s?bin\//.test(path) && await ok(deps, ["test", path, "-ef", alternate])) r = await query(alternate);
  return r.code ? [] : r.stdout.trim().split("\n").flatMap((line) => line.split(": ")[0]?.split(", ") ?? []).filter(Boolean);
}

export function packageLabels(packages: Package[]) { return packages.map(({ pkg }) => pkg).join(", "); }

async function showInventory(deps: Deps, family: Family, inv: NonNullable<Awaited<ReturnType<typeof inventory>>>) {
  const manager = managerName[family];
  deps.out(`login shell: ${inv.shell}\n`);
  const rows = await Promise.all(inv.tools.map(async (tool) => {
    const { name, path, candidates, conforming, pkg, repo, sha, version, strict } = tool;
    const describe = async (p: string) => {
      let label = "standalone";
      if (sha && conforming.includes(p)) label = `pinned-binary: ${version}`;
      else if (repo && conforming.includes(p)) label = `vendor-repo: ${repo}/${pkg}`;
      else if ([inv.brew, "/home/linuxbrew/.linuxbrew", "/opt/homebrew"].some((prefix) => prefix && p.startsWith(`${prefix}/`))) label = "brew";
      else if (p.startsWith(`${deps.homedir}/`)) label = "user-local";
      else if (appleSystem(deps, p)) label = "macOS";
      else {
        const owners = await packageOwner(deps, family, p);
        if (owners.length) label = `${manager}: ${[...new Set(owners)].join(", ")}`;
      }
      return `${label} (${p})`;
    };
    const active = path ? await describe(path) : `missing from login PATH${candidates[0] ? ` (found off PATH: ${await describe(candidates[0])})` : ""}`;
    const duplicates = path ? candidates.filter((p) => p !== path) : candidates.slice(1);
    const extra = duplicates.length ? `; duplicate${duplicates.length === 1 ? "" : "s"}: ${(await Promise.all(duplicates.map(describe))).join(", ")}` : "";
    const expected = strict && !conforming.includes(path) ? `; expected ${repo ? `vendor-repo ${repo}/${pkg}` : pkg ? `${manager} ${pkg}` : `pinned-binary ${version}`}${conforming.length ? " (shadowed or not on PATH)" : " (missing)"}` : "";
    return `${name}: ${active}${extra}${expected}`;
  }));
  deps.out(`${rows.join("\n")}\n`);
}

/** Homebrew on PATH or at its standard prefix (Apple silicon, then Intel). */
async function brewBin(deps: Deps) {
  for (const bin of ["brew", "/opt/homebrew/bin/brew", "/usr/local/bin/brew"]) if (await ok(deps, [bin, "--version"])) return bin;
  return undefined;
}

export async function installPackages(deps: Deps, family: Family, missing: Package[]) {
  if (family === "macos") {
    const brew = await brewBin(deps);
    if (!brew) throw new HxError(`Homebrew is not installed: install it from https://brew.sh and rerun, or install these yourself: ${packageLabels(missing)}`);
    // Homebrew installs as the user; it refuses to run under sudo.
    const code = await deps.spawn([brew, "install", ...missing.map(({ pkg }) => pkg)], io(deps));
    if (code) throw new HxError(`brew install failed (exit ${code}): ${packageLabels(missing)} (see brew output above)`);
    return;
  }
  const elevate = deps.isRoot ? [] : ["sudo", "-n", "--"];
  const run = async (argv: string[], label: string, packages = missing) => {
    const code = await deps.spawn([...elevate, ...argv], io(deps));
    if (code) throw new HxError(`${label} failed (exit ${code}): ${packageLabels(packages)} (see ${argv[0]} output above)`);
  };
  const system = missing.filter(({ repo }) => !repo);
  if (family === "debian") await run(["/usr/bin/apt-get", "update"], "package index refresh");
  const manager = family === "fedora" ? "/usr/bin/dnf" : "/usr/bin/apt-get";
  if (system.length) await run([manager, "install", "-y", ...(family === "fedora" ? [] : ["--"]), ...system.map(({ pkg }) => pkg)], "system package installation", system);
  const vendor = missing.filter(({ repo }) => repo === vendorDocker);
  if (vendor.length) {
    const repos = await deps.exec([manager, "repo", "list", "--enabled"]);
    if (repos.code) throw new HxError(`failed to inspect ${vendorDocker} repository (exit ${repos.code})`);
    if (!repos.stdout.split("\n").some((line) => line.split(/\s+/)[0] === vendorDocker)) {
      await run([manager, "config-manager", "addrepo", "--from-repofile=https://download.docker.com/linux/fedora/docker-ce.repo"], "official Docker repository setup", vendor);
    }
    await run([manager, "install", "-y", `--from-repo=${vendorDocker}`, ...vendor.map(({ pkg }) => pkg)], "vendor package installation", vendor);
  }
}

export async function runMe(deps: Deps, { action, dry, profile, repo }: MeRequest, site: EnvSite = {}): Promise<number> {
  if (deps.isRoot) throw new HxError("hx me refuses to run as root; run as your normal account");
  const resolved = await checkSource(deps, repo, site);
  const bin = await chezmoiBin(deps);
  if (!await ok(deps, [bin, "--version"])) throw new HxError("chezmoi is not installed; run hx init --environment");
  if (action === "update") await pullSource(deps);
  const selected = profile ?? await site.profile?.(deps) ?? "base";
  if (action === "status") deps.out(`dotfiles: ${resolved.repo.spec} (from ${resolved.from}), profile ${selected}\n`);
  let loginPath: string | undefined;
  let installer: Family | undefined;
  if (action !== "diff") {
    const platform = await mePlatform(deps);
    const family = packageFamily(platform);
    let inv = family && await inventory(deps, family, selected);
    if (family && inv) {
      installer = family;
      if (action === "status" || dry) await showInventory(deps, family, inv);
      else if (inv.missing.length) {
        await installPackages(deps, family, inv.missing);
        inv = await inventory(deps, family, selected);
        if (inv?.missing.length) throw new HxError(`system packages still missing after installation: ${packageLabels(inv.missing)}`);
      }
      loginPath = inv?.path;
    } else if (!family && platform.family !== "nixos" && await declaresTools(deps)) {
      deps.err(`hx installs declared packages with dnf, apt or Homebrew; ${platform.pretty} has none of them, so install the tools in .chezmoidata.toml yourself\n`);
    } else if (action === "status") deps.out("packages: none declared for this OS ([sources] in .chezmoidata.toml)\n");
  }
  // Use the same PATH for user-local tool installers as for the availability check.
  const executable = loginPath && bin === "chezmoi" ? (await deps.exec(["sh", "-c", "command -v chezmoi"])).stdout.trim() : bin;
  const code = await deps.spawn(["env", `HX_DOTFILES_PROFILE=${selected}`, ...(loginPath ? [`PATH=${loginPath}`] : []), executable || bin,
    "--source", source(deps), "--destination", deps.homedir,
    ...(dry ? ["--dry-run", "--verbose"] : []), action === "update" ? "apply" : action,
    ...(action === "diff" ? ["--exclude=scripts", "--use-builtin-diff"] : action === "status" ? ["--exclude=scripts"] : []),
  ], io(deps));
  if (!code && !dry && installer && (action === "apply" || action === "update")) {
    const inv = await inventory(deps, installer, selected);
    const unavailable = inv?.tools.filter((tool) => tool.strict && !tool.conforming.includes(tool.path)) ?? [];
    if (unavailable.length) throw new HxError(`declared tools not active after apply: ${unavailable.map(({ name }) => name).join(", ")}; run hx me status to see their sources`);
    const duplicates = inv?.tools.filter((tool) => tool.strict && tool.candidates.filter((p) => !appleSystem(deps, p)).length > 1) ?? [];
    if (duplicates.length) throw new HxError(`duplicate tool installations: ${duplicates.map(({ name }) => name).join(", ")}; run hx me status before removing an alternate source`);
  }
  return code;
}

const CHEZMOI = "2.69.4";
const checksums: Record<string, [string, string]> = {
  "linux-x64": ["linux_amd64", "5054cf09cb2993725f525c8bb6ec3ff8625489ecfc061e019c17e737e7c7057b"],
  "linux-arm64": ["linux_arm64", "560fb76182a3da7db7d445953cfa82fefbdc59284c8c673bb22363db9122ee4e"],
  "darwin-x64": ["darwin_amd64", "bb4954fe9272663a35a313b0b7f0aa58eed35ef0ef8ea1d698fce40670cc28b2"],
  "darwin-arm64": ["darwin_arm64", "690ab2618e44e7a78b0ba2e541951ce3bde59c1cf9bc2d491850e8700607b9d4"],
};
const installChezmoi = `set -eu
umask 077
work=$(mktemp -d "\${TMPDIR:-/tmp}/hx-chezmoi.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
trap 'exit 1' HUP INT TERM
curl -fsSL "$1" -o "$work/archive"
if command -v sha256sum >/dev/null 2>&1; then
  printf '%s  %s\\n' "$2" "$work/archive" | sha256sum -c --status
else
  printf '%s  %s\\n' "$2" "$work/archive" | shasum -a 256 -c --status
fi
mkdir -p "$(dirname "$3")"
tar -xzf "$work/archive" -C "$work" chezmoi
install -m 755 "$work/chezmoi" "$3"`;

/** Ask for a repository until one parses; an empty answer skips environment setup. */
async function askRepo(deps: Deps): Promise<DotfilesRepo | undefined> {
  for (;;) {
    const answer = (await deps.ask("Your chezmoi dotfiles repository (owner/repo, git URL or local path; empty to skip): ")).trim();
    if (!answer) return undefined;
    try { return parseRepo(answer, deps.homedir); } catch (e) { deps.err(`${(e as Error).message}\n`); }
  }
}

export interface SetupOptions { profile?: Profile | undefined; repo?: string | undefined; site?: EnvSite }

/** Clone, install declared packages, apply. 0 also when the user declines a step that needs their consent. */
export async function setupEnvironment(deps: Deps, platform: Platform, interactive: boolean, opts: SetupOptions = {}): Promise<number> {
  if (deps.isRoot) throw new HxError("set up your environment as your normal account, not root");
  const site = opts.site ?? {};
  let resolved = await resolveRepo(deps, opts.repo, site);
  if (!resolved) {
    if (!interactive) throw new HxError(noRepo(deps).replace("run hx init --environment, ", ""), 2);
    const repo = await askRepo(deps);
    if (!repo) { deps.out("Skipped environment setup: no dotfiles repository given.\n"); return 0; }
    resolved = { repo, from: "prompt" };
  }
  const { repo } = resolved;
  const profile = opts.profile ?? await site.profile?.(deps) ?? "base";
  const bin = await chezmoiBin(deps);
  const installed = await ok(deps, [bin, "--version"]);
  const initialized = await hasSource(deps);
  if (initialized) await checkOrigin(deps, resolved);
  else if (await ok(deps, ["test", "-e", source(deps)]) || await ok(deps, ["test", "-L", source(deps)])) {
    throw new HxError(`existing chezmoi source ${source(deps)} is not a git checkout; move it aside before initializing`);
  }

  const run = async (argv: string[], label: string) => {
    const code = await deps.spawn(argv, { stdin: interactive ? "inherit" : "ignore" });
    if (code) throw new HxError(`${label} failed (exit ${code})`);
  };
  const required = ["git", ...(!installed ? ["curl", "tar"] : [])];
  const missing = [];
  for (const command of required) if (!await ok(deps, [command, "--version"])) missing.push(command);
  if (missing.length) await installBootstrap(deps, platform, interactive, missing, run);
  if (!installed) {
    const asset = checksums[`${deps.platform}-${deps.arch}`];
    if (!asset) throw new HxError(`no pinned chezmoi build for ${deps.platform}-${deps.arch}; install chezmoi (https://chezmoi.io/install) and rerun`);
    await run(["sh", "-c", installChezmoi, "hx-chezmoi", `https://github.com/twpayne/chezmoi/releases/download/v${CHEZMOI}/chezmoi_${CHEZMOI}_${asset[0]}.tar.gz`, asset[1], bin], "install chezmoi");
  }
  if (!initialized && !await clone(deps, platform, repo, interactive, run)) return 0;
  if (resolved.from === "prompt" || resolved.from === "--dotfiles") {
    if ((await readClientConfig(deps)).environment?.repo !== repo.spec) {
      deps.out(`Saved dotfiles repository ${repo.spec} to ${await saveEnvironmentRepo(deps, repo.spec)}\n`);
    }
  }
  const family = packageFamily(platform);
  if (interactive && family && family !== "macos" && await declaresTools(deps) && !await ok(deps, ["sudo", "-n", "true"])) {
    await run(["sudo", "-v"], "authorize the environment package installation");
  }
  const code = await runMe(deps, { action: "apply", dry: false, profile, repo: repo.spec }, site);
  if (code || profile !== "dev") return code;
  return loginShellZsh(deps, interactive, run);
}

type Run = (argv: string[], label: string) => Promise<void>;

async function installBootstrap(deps: Deps, platform: Platform, interactive: boolean, missing: string[], run: Run) {
  const family = packageFamily(platform);
  if (platform.family === "nixos") throw new HxError(`install ${missing.join(", ")} declaratively and rerun hx init --environment`);
  if (family === "macos") throw new HxError(`install ${missing.join(", ")} and rerun hx init --environment (git comes with the Xcode Command Line Tools: xcode-select --install)`);
  if (!family) throw new HxError(`install ${missing.join(", ")} with your package manager and rerun hx init --environment`);
  const sudo = ["sudo", ...(!interactive ? ["-n"] : [])];
  if (family === "debian") await run([...sudo, "apt-get", "update"], "apt-get update");
  await run([...sudo, family === "fedora" ? "dnf" : "apt-get", "install", "-y", ...missing], "install bootstrap tools");
}

const ghCredential = ["-c", "credential.https://github.com.helper=", "-c", "credential.https://github.com.helper=!gh auth git-credential"];

/** Clone into the chezmoi source directory. False: the user declined GitHub sign-in. */
async function clone(deps: Deps, platform: Platform, repo: DotfilesRepo, interactive: boolean, run: Run): Promise<boolean> {
  const dest = source(deps);
  const ghClone = () => run(["gh", "repo", "clone", repo.url, dest, "--", ...ghCredential], "clone private dotfiles");
  if (repo.https && await ok(deps, ["gh", "auth", "status", "--hostname", "github.com"])) {
    await ghClone();
    return true;
  }
  // Anonymous first: a public repository needs no account, and git never stops to ask for a password.
  const quiet = repo.https || !interactive ? ["env", "GIT_TERMINAL_PROMPT=0"] : [];
  const code = await deps.spawn([...quiet, "git", "clone", "--", repo.url, dest], { stdin: interactive ? "inherit" : "ignore" });
  if (!code) return true;
  if (!repo.https) throw new HxError(`git clone ${repo.url} failed (exit ${code}); check the address and that this account can read it`);
  const how = "gh auth login --hostname github.com --web";
  if (!interactive) throw new HxError(`needs gh login: ${repo.spec} did not clone anonymously; if it is private, run ${how}, then rerun hx init --environment`);
  if (!await deps.prompt(`${repo.spec} did not clone without signing in: it is private or does not exist. Declining skips cloning and applying the profile. Sign in to GitHub with gh to clone it? [y/N] `)) {
    deps.out(`Skipped GitHub sign-in; dotfiles not cloned. To continue later: ${how}, then hx init --environment.\n`);
    return false;
  }
  if (!await ok(deps, ["gh", "--version"])) {
    const family = packageFamily(platform);
    const brew = family === "macos" ? await brewBin(deps) : undefined;
    if (family === "fedora" || family === "debian") await installBootstrap(deps, platform, interactive, ["gh"], run);
    else if (brew) await run([brew, "install", "gh"], "install the GitHub CLI");
    else throw new HxError("the GitHub CLI (gh) is not installed: install it from https://cli.github.com and rerun hx init --environment");
  }
  await run(["gh", "auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web"], "GitHub login");
  await ghClone();
  return true;
}

/** The dev profile's login shell: validated zsh, set with chsh. */
async function loginShellZsh(deps: Deps, interactive: boolean, run: Run): Promise<number> {
  const shell = (await deps.exec(["sh", "-c", "command -v zsh"])).stdout.trim();
  if (!shell.startsWith("/") || shell.includes("\n")) throw new HxError("zsh is not on PATH; login shell unchanged");
  await run([shell, "-i", "-c", "exit"], "validate interactive zsh (login shell unchanged on failure)");
  const account = (await deps.exec(["id", "-un"])).stdout.trim();
  if (deps.platform === "darwin") {
    if (await accountShell(deps, account) === shell) return 0;
    const allowed = await deps.exec(["cat", "/etc/shells"]);
    if (allowed.code || !allowed.stdout.split("\n").includes(shell)) throw new HxError(`validated zsh is not registered in /etc/shells; login shell unchanged`);
    if (!interactive) throw new HxError(`login shell is not zsh; run chsh -s ${shell}`);
    // macOS chsh asks for the account password itself; no sudo.
    await run(["chsh", "-s", shell], "set login shell to zsh");
    if (await accountShell(deps, account) !== shell) throw new HxError("login shell readback did not match zsh");
    return 0;
  }
  const passwd = await deps.exec(["getent", "passwd", account]);
  if (passwd.code || !account) throw new HxError("cannot identify login shell; unchanged");
  if (passwd.stdout.trim().split(":").at(-1) !== shell) {
    const allowed = await deps.exec(["getent", "shells"]);
    if (allowed.code || !allowed.stdout.split("\n").includes(shell)) throw new HxError("validated zsh is not registered in /etc/shells; login shell unchanged");
    await run(["sudo", ...(!interactive ? ["-n"] : []), "chsh", "-s", shell, account], "set login shell to zsh");
    if ((await deps.exec(["getent", "passwd", account])).stdout.trim().split(":").at(-1) !== shell) throw new HxError("login shell readback did not match zsh");
  }
  return 0;
}
