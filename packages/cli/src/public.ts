#!/usr/bin/env bun
// Public hx client: one command table, no fleet commands or names. Plugin commands come from the hosts.
import { readFile } from "node:fs/promises";
import { parseTop, type Top } from "./args.ts";
import { jsonValue } from "./call-result.ts";
import { realDeps } from "./deps.ts";
import { discover } from "./discovery.ts";
import { hostService, SERVICE_USAGE, serviceOptions } from "./host/host-service.ts";
import { publicHostCommand, publicHostOptions } from "./host/public-host.ts";
import { detectPlatform, normalizeName, runInit, tailscaleLogin, type PlanCtx } from "./init.ts";
import { ME_ACTIONS, ME_FLAGS, parseMeArgs, runMe, setupEnvironment } from "./environment.ts";
import { nodeReport } from "./nodes.ts";
import { resolvePeers, runOnPeers } from "./remote.ts";
import { sshSession, SSH_USAGE } from "./ssh.ts";
import { HxError, isGroup, selectPeer, tailscaleState } from "./tailnet-inventory.ts";
import { SYNC_USAGE, transferCommand } from "./transfer.ts";
import { pluginCommand, PLUGIN_USAGE } from "./plugin-list.ts";
import { hostPlugins, initHostSetup, managePlugin, MANAGE_USAGE } from "./plugin-manage.ts";
import { hostConfigPath, SYSTEM_HOST_CONFIG } from "./host/config-file.ts";
import { HOST_CONFIG_SCHEMA } from "./host/config-schema.ts";
import type { Deps } from "./types.ts";

export { publicHostCommand };
import { privateHelp, runPrivate } from "./public/commands.ts";
import { complete, completionScript } from "./public/completion.ts";
import { closest, listCommands, runPlugin } from "./public/dispatch.ts";
import { remoteHx } from "./public/remote-manage.ts";
import { healthRollup } from "./public/health.ts";
import { expand, SHORTHAND_USAGE } from "./public/shorthands.ts";
import { specsDiff } from "./public/specs-diff.ts";
import { configPath, loginResolver, readClientConfig } from "./public/login.ts";
import { MCP_HELP, MCP_USAGE, parseMcpFlags, publicMcp } from "./public/mcp.ts";
import { PLUGIN_SHOW_USAGE, showPlugin } from "./public/plugin-show.ts";
import { autoUpdate, channelBase, DOWNLOAD_PLATFORMS, downloadRelease, readChannelState, rollback, scheduleAutoUpdate, selfUpdateBlocker, updateFromChannel } from "./update-channel/apply.ts";
import { autoDue, DAYS, type UpdatePolicy } from "./update-channel/policy.ts";

export const UPDATE_USAGE = "hx update [--dry-run] [--channel <name>] | hx update --auto | hx update --rollback | hx update --status [--json] | hx update --download <dir> [--platform linux-x64|linux-arm64|darwin-arm64] [--version <x.y.z>] [--json] | hx @<node>|@all update";

/** Where a command may run: on this device only, or also probed / executed against @node (and @all). */
type Reach = "local" | "node" | "all" | "required";

interface Command {
  name: string;
  usage: string;
  summary: string;
  reach: Reach;
  /** More than the usage line: printed by `hx help <command>` and `hx <command> --help`. */
  details?: (deps: Deps) => string;
  run: (top: Top, deps: Deps) => Promise<number>;
}

const PLUGIN_USAGES = `${PLUGIN_USAGE} | ${PLUGIN_SHOW_USAGE} | ${MANAGE_USAGE}`;
const HOST_USAGE = `hx host [--config <file>] [--check-config] | ${SERVICE_USAGE}`;

const PLUGIN_DETAILS = () => `  list     every official plugin in this build, its state on this device's host and its risk
  show     one plugin: what it does, its commands and flags, the settings it takes and how to enable it
  risk     read-only reads the machine; mutating changes it; sensitive handles secrets or the audit log (node owner only)
  enable   a read-only plugin switches on at once; a mutating or sensitive one prints what it allows and needs a yes;
           a plugin with required settings is added to the host config by hand
  apply    enable and disable edit the host config; --restart also restarts the hx-host service that reads it
  remote   hx @<node> plugin enable|disable runs on that node like hx run (Tailscale SSH as your login, else its exec plugin), with --restart
`;

const HOST_DETAILS = (deps: Deps) => `  config   without --config: ${hostConfigPath(deps)} for you, ${SYSTEM_HOST_CONFIG} for root and the Linux service
           (macOS: the agent reads yours); no file serves the read-only plugins.
           --check-config validates a file and loads your plugins without serving
  keys     schemaVersion: ${HOST_CONFIG_SCHEMA}; plugins: names from hx plugin list; settings: per plugin, see hx plugin show <name>;
           modules: your own plugins (local TypeScript files, relative to the config); allowedLogins: "<login>" or "tag:<name>" -> read|write|{ceiling, plugins}
           (default: only this node's own user); operator: {"user", "home"}, the account operator-only procedures run
           as (Linux: the host must run as root or as that account, hx host install --user root; macOS: your login only);
           listen: an IP address to bind instead of the Tailscale one, for a host behind a forwarded port (let only tailnet traffic reach it)
  modules  each file is one of your plugins: it exports procedures built with @hx-exec/sdk (npm i -D @hx-exec/sdk for types; the host supplies it).
           The host checks requests against your declared schemas; its testHost runs your procedures in tests.
           Your plugins run with the host's privileges, unsandboxed: load only code you trust
  install  --user selects the host account. It must be able to read hx, its config and plugins.
           Linux requires root to install at boot. macOS starts at login and requires that login account (no sudo).
           --dry-run previews changes. Status exits 0 when enabled and active, otherwise 3.
  apply    restart the host after changing its config or a plugin file
  updates  --auto-update schedules hourly signed update checks. Updating the running binary restarts the host.
`;

const INIT_DETAILS = () => `  installs Tailscale if missing, enables it at boot, names this device and signs in (opens a browser); uses sudo.
  --dry-run prints every step first. --plugins writes this device's host config; mutating plugins need --yes.
  --environment then sets up your dotfiles with chezmoi (see hx help me); --dotfiles <repo> names the repository
           and implies --environment. Without a repository configured, it asks for one and saves it.
`;

const ME_USAGE = `hx me ${ME_ACTIONS.join("|")} ${ME_FLAGS}`;
const ME_DETAILS = (deps: Deps) => `  your chezmoi dotfiles on this device; hx init --environment clones them first.
  apply    install the packages .chezmoidata.toml declares for this OS (dnf, apt or Homebrew), then chezmoi apply
           --dry-run lists the tools and what would change, without changing anything
  diff     what apply would change in your files
  update   git pull --ff-only the dotfiles, then apply
  status   which repository and profile are in use, the declared tools and where your login shell finds them
  repo     --dotfiles, then $HX_DOTFILES_REPO, then environment.repo in ${configPath(deps)}
           forms: owner/repo (GitHub), a git URL, or a local path
  profile  base (default), dev or server, passed to your templates as $HX_DOTFILES_PROFILE
`;

const login = async (deps: Deps) => loginResolver(await readClientConfig(deps), deps);

function noExtras(top: Top, usage: string, allowed: string[] = []) {
  const extra = top.rest.slice(1).find((arg) => !allowed.includes(arg));
  if (extra !== undefined || top.passthrough || top.globals.yes || top.globals.full || top.globals.maxBytes !== undefined) {
    throw new HxError(`usage: ${usage}`, 2);
  }
}

const INIT_USAGE = "hx init [--name <device-name>] [--plugins <a,b|read-only|none> [--yes]] [--environment [--dotfiles <repo>]] [--dry-run]";

/** Take `--flag value` or `--flag=value` out of `args`. `lax` leaves a missing value for the caller to report. */
function takeOption(args: string[], flag: string, usage: string, lax = false) {
  const rest: string[] = [];
  let value: string | undefined;
  let present = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg !== flag && !arg.startsWith(`${flag}=`)) { rest.push(arg); continue; }
    if (present && !lax) throw new HxError(`usage: ${usage}`, 2);
    present = true;
    value = arg === flag ? args[++i] : arg.slice(flag.length + 1);
    if (!lax && (!value || value.startsWith("-"))) throw new HxError(`usage: ${usage}`, 2);
  }
  return { value, present, rest };
}

const commands: Command[] = [
  { name: "help", usage: "hx help [command] | hx @<node> help", summary: "this help, a command's usage, or what a node serves", reach: "node",
    run: async (top, deps) => {
      if (top.selector) return listCommands({ ...top, rest: [] }, deps);
      const name = top.rest[1];
      if (!name) { deps.out(usage() + await privateHelp(deps, local)); return 0; }
      const command = commands.find((c) => c.name === name);
      if (command) { commandHelp(command, deps); return 0; }
      const own = await runPrivate([name, "--help"], { ...top, rest: top.rest.slice(1), globals: { ...top.globals, help: true } }, deps);
      if (own !== undefined) return own;
      return dispatchPlugin({ ...top, rest: top.rest.slice(1), globals: { ...top.globals, help: true } }, deps);
    } },
  { name: "version", usage: "hx [@<node>|@all] version [--json]", summary: "this client's version (also --version, -V), or the hx host version a node reports", reach: "all",
    run: async (top, deps) => {
      noExtras(top, "hx [@<node>|@all] version [--json]");
      if (!top.selector) {
        deps.out(top.globals.json ? jsonValue({ version: deps.version, platform: deps.platform, arch: deps.arch }, deps) + "\n" : `hx ${deps.version} (${deps.platform}-${deps.arch})\n`);
        return 0;
      }
      const nodes = await discover(deps, top.selector, true);
      const rows = nodes.map((n) => ({ node: n.peer.name, status: n.status, version: n.host?.version }));
      deps.out(top.globals.json ? jsonValue(rows, deps) + "\n" : rows.map((r) => `${r.node}  ${r.version ?? r.status}\n`).join(""));
      return 0;
    } },
  { name: "auth", usage: "hx [@<node>] auth", summary: "who you are on the tailnet (and how @node is addressed); sends no credentials", reach: "node",
    run: async (top, deps) => {
      noExtras(top, "hx [@<node>] auth [--json]");
      const state = await tailscaleState(deps);
      const self = state.peers.find((p) => p.self);
      const peer = top.selector ? selectPeer(state.peers, top.selector, (p) => p) : undefined;
      const view = { node: self?.name, account: state.loginUser, tailnet: state.tailnet,
        ...(peer ? { target: { node: peer.name, dns: peer.dns, ips: peer.ips, os: peer.os, online: peer.online } } : {}) };
      if (top.globals.json) { deps.out(jsonValue(view, deps) + "\n"); return 0; }
      deps.out(`signed in to Tailscale\n  node     ${view.node ?? "?"}\n  account  ${view.account ?? "?"}\n  tailnet  ${view.tailnet ?? "?"}\n`);
      if (peer) deps.out(`target @${peer.name}\n  address  ${peer.ips[0] ?? peer.dns}\n  os       ${peer.os ?? "?"}\n  online   ${peer.online ? "yes" : "no"}\n`);
      deps.out("hx sends no credentials; hosts identify you through your Tailscale node.\n");
      return 0;
    } },
  { name: "nodes", usage: "hx [@<node>|@all] nodes [--json]", summary: "tailnet nodes, hx host status, versions and plugins", reach: "all",
    run: async (top, deps) => {
      noExtras(top, "hx [@<node>|@all] nodes [--json]");
      const report = nodeReport(await discover(deps, top.selector, true));
      deps.out((top.globals.json ? jsonValue(report.data, deps) : report.text) + "\n");
      return 0;
    } },
  { name: "plugin", usage: PLUGIN_USAGES, summary: "official plugins: list or show them, enable or disable them on a host", reach: "all",
    details: PLUGIN_DETAILS,
    run: async (top, deps) => {
      const usage = PLUGIN_USAGES;
      const { value: config, rest } = takeOption(top.rest.slice(1), "--config", usage);
      const restart = rest.includes("--restart");
      const [action, name, ...extra] = rest.filter((arg) => arg !== "--restart");
      if (restart && action !== "enable" && action !== "disable") throw new HxError(`usage: ${usage}`, 2);
      if (top.passthrough || top.globals.full || top.globals.maxBytes !== undefined) throw new HxError(`usage: ${usage}`, 2);
      if (action === "enable" || action === "disable") {
        if (!name || extra.length || top.globals.json) throw new HxError(`usage: ${MANAGE_USAGE}`, 2);
        if (isGroup(top.selector)) throw new HxError(`plugin ${action} changes one node at a time; choose @node`, 2);
        if (top.selector) {
          if (name.startsWith("-")) throw new HxError(`usage: ${MANAGE_USAGE}`, 2);
          const args = ["plugin", action, name, "--restart", ...(config ? ["--config", config] : []), ...(top.globals.yes ? ["--yes"] : [])];
          return remoteHx(top.selector, args, deps, { need: "service", login: await login(deps) });
        }
        return managePlugin(action, name, deps, { ...(config ? { config } : {}), restart, yes: top.globals.yes });
      }
      if (action === "show") {
        if (!name || extra.length || top.globals.yes || top.selector) throw new HxError(`usage: ${PLUGIN_SHOW_USAGE}`, 2);
        return showPlugin(name, (await hostPlugins(deps, config ? { config } : {})).plugins, Boolean(top.globals.json), deps);
      }
      if (action !== "list" || name !== undefined || top.globals.yes || (config && top.selector)) throw new HxError(`usage: ${usage}`, 2);
      const enabled = top.selector ? undefined : (await hostPlugins(deps, config ? { config } : {})).plugins;
      return pluginCommand({ ...(top.selector ? { selector: top.selector } : {}), ...(enabled ? { enabled } : {}), rest: ["plugin", "list"], json: Boolean(top.globals.json), direct: true }, deps);
    } },
  { name: "init", usage: INIT_USAGE, summary: "install Tailscale, name this device, sign in and set up hx host plugins", reach: "local",
    details: INIT_DETAILS,
    run: async (top, deps) => {
      const named = takeOption(top.rest.slice(1), "--name", INIT_USAGE, true);
      const listed = takeOption(named.rest, "--plugins", INIT_USAGE);
      const dotfiles = takeOption(listed.rest, "--dotfiles", INIT_USAGE);
      let name: string | undefined;
      if (named.present) {
        name = named.value === undefined ? undefined : normalizeName(named.value);
        if (!name) throw new HxError(`invalid device name ${JSON.stringify(named.value ?? "")}: use 1-63 lowercase letters, digits and hyphens, not starting or ending with a hyphen`, 2);
      }
      noExtras({ ...top, rest: ["init", ...dotfiles.rest], globals: { ...top.globals, yes: top.globals.yes && !listed.present } }, INIT_USAGE, ["--dry-run", "--environment"]);
      const dryRun = dotfiles.rest.includes("--dry-run");
      const platform = await detectPlatform(deps, () => readFile("/etc/os-release", "utf8"));
      const host = await initHostSetup(deps, listed.value, { dryRun, yes: top.globals.yes });
      const dotfilesStep = dotfiles.present || dotfiles.rest.includes("--environment") ? {
        enabled: true,
        plan: `Set up my environment: clone ${dotfiles.value ?? "your dotfiles repository"} with chezmoi, install its declared packages and apply`,
        run: () => setupEnvironment(deps, platform, deps.tty.stdin && deps.tty.stderr, { repo: dotfiles.value }),
      } : undefined;
      const environment = followUps([host, dotfilesStep]);
      return runInit({ deps, platform, login: tailscaleLogin, name, core: true, ...(environment ? { environment } : {}) }, { dryRun });
    } },
  { name: "me", usage: ME_USAGE, summary: "your chezmoi dotfiles on this device: set them up, preview, update and inspect", reach: "local",
    details: ME_DETAILS,
    run: async (top, deps) => {
      // chezmoi streams its own output; there is no JSON form to return.
      if (top.passthrough || top.globals.json || top.globals.yes || top.globals.full) throw new HxError(`usage: ${ME_USAGE}`, 2);
      return runMe(deps, parseMeArgs(top.rest.slice(1), false, `usage: ${ME_USAGE}`));
    } },
  { name: "ssh", usage: SSH_USAGE.slice("usage: ".length) + "  (default login: config file, else your user name)", summary: "interactive Tailscale SSH session or one command", reach: "node",
    run: async (top, deps) => sshSession(top, deps, await login(deps)) },
  { name: "run", usage: "hx @<node>|@all run -- <command...>", summary: "run a command over Tailscale SSH as your login (or a node's exec plugin, as its host account)", reach: "required",
    run: async (top, deps) => {
      if (!top.selector || !top.passthrough?.length || top.rest.length !== 1 || top.globals.yes || top.globals.full) throw new HxError("usage: hx @<node>|@all run -- <command...>", 2);
      const loginFor = await login(deps);
      return runOnPeers(await resolvePeers(top.selector, deps), top.passthrough, deps,
        { json: isGroup(top.selector) && top.globals.json, maxBytes: top.globals.maxBytes, login: (peer) => loginFor(peer.name) });
    } },
  { name: "cp", usage: "hx cp <src> <dst> [--as <user>] [--checksum] [--allow-nextcloud-data]   (paths may be @node:/path)", summary: "copy a file or directory between this device and nodes", reach: "local",
    run: async (top, deps) => transferCommand("cp", top, deps, transferLogin(await login(deps))) },
  { name: "sync", usage: SYNC_USAGE, summary: "sync a directory between this device and nodes", reach: "local",
    run: async (top, deps) => transferCommand("sync", top, deps, transferLogin(await login(deps))) },
  { name: "completion", usage: "hx completion <bash|zsh|fish>", summary: "print a shell completion script", reach: "local",
    run: async (top, deps) => {
      const [, shell, ...extra] = top.rest;
      if (!shell || extra.length) throw new HxError("usage: hx completion <bash|zsh|fish>", 2);
      deps.out(completionScript(shell));
      return 0;
    } },
  { name: "update", usage: UPDATE_USAGE, summary: "install the newest signed release here, on a node or on every host", reach: "all",
    run: async (top, deps) => updateCommand(top, deps) },
  { name: "host", usage: HOST_USAGE, summary: "serve this machine's plugins to your tailnet devices (Linux, macOS); install starts it at boot on Linux or login on macOS", reach: "local",
    details: HOST_DETAILS,
    // Parsed from raw argv in publicMain: host flags are not client globals.
    run: () => { throw new HxError(`usage: ${HOST_USAGE}`, 2); } },
  { name: "mcp", usage: MCP_USAGE, summary: "serve nodes, disk and plugin tools over MCP stdio (filters: --read-only, --plugin; run only with --allow-run; secrets writes only with --allow-secrets-writes; file transfers only with --allow-files)", reach: "local",
    details: (deps) => MCP_HELP + `config: ${configPath(deps)}\n`,
    run: async (top, deps) => {
      // --read-only: no write tool, no run, no secrets writes; --plugin / --exclude-plugin: which plugins (and the disk
      // builtin) are served. nodes is always served. Filters also hold when a client calls an unlisted tool by name.
      if (top.passthrough || top.globals.json || top.globals.yes || top.globals.full || top.globals.maxBytes !== undefined) throw new HxError(`usage: ${MCP_USAGE}`, 2);
      const flags = parseMcpFlags(top.rest.slice(1));
      return publicMcp(deps, { ...flags, login: await login(deps) });
    } },
];

type FollowUp = NonNullable<PlanCtx["environment"]>;
/** The steps init runs after the device is set up, in order; the first failure stops the rest. */
function followUps(steps: (FollowUp | undefined)[]): FollowUp | undefined {
  const present = steps.filter((s): s is FollowUp => !!s);
  if (present.length < 2) return present[0];
  return {
    enabled: present.some((s) => s.enabled),
    plan: present.map((s) => s.plan).join("\n   "),
    run: async () => {
      for (const step of present) if (step.enabled) { const code = await step.run(); if (code) return code; }
      return 0;
    },
  };
}

function updateCommand(top: Top, deps: Deps): Promise<number> | number {
  const args = top.rest.slice(1);
  let channel: string | undefined;
  const flags: string[] = [];
  const download: Partial<Record<"download" | "platform" | "version", string>> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const [, key, value] = /^--(download|platform|version)(?:=(.*))?$/.exec(arg) ?? [];
    if (arg === "--channel") channel = args[++i];
    else if (arg.startsWith("--channel=")) channel = arg.slice(10);
    else if (key) download[key as keyof typeof download] = value ?? args[++i] ?? "";
    else flags.push(arg);
  }
  const mode = flags.filter((f) => f === "--auto" || f === "--rollback" || f === "--status");
  const usageError = () => new HxError(`usage: ${UPDATE_USAGE}`, 2);
  if (top.passthrough || top.globals.yes || top.globals.full || mode.length > 1 || flags.some((f) => !["--auto", "--rollback", "--status", "--dry-run"].includes(f)) ||
      (channel !== undefined && !/^[a-z][a-z0-9-]{0,31}$/.test(channel)) || (mode.length && (channel !== undefined || flags.includes("--dry-run"))) ||
      (top.globals.json && mode[0] !== "--status" && download.download === undefined) ||
      (Object.keys(download).length && (!download.download || mode.length || flags.includes("--dry-run") || top.selector ||
        (download.platform !== undefined && !(DOWNLOAD_PLATFORMS as readonly string[]).includes(download.platform))))) throw usageError();
  return (async () => {
    if (top.selector) {
      // --auto is this device's own policy; a host gets one from hx host install --auto-update.
      if (mode[0] === "--auto" || (isGroup(top.selector) && mode[0] === "--rollback")) throw usageError();
      return remoteHx(top.selector, ["update", ...args, ...(top.globals.json ? ["--json"] : [])], deps,
        { need: "binary", login: await login(deps), json: isGroup(top.selector) && top.globals.json });
    }
    const { update: policy } = await readClientConfig(deps);
    if (mode[0] === "--status") return updateStatus(deps, policy, Boolean(top.globals.json));
    if (mode[0] === "--rollback") return rollback(deps);
    if (mode[0] === "--auto") return autoUpdate(deps, policy);
    if (download.download) {
      return downloadRelease(deps, { dir: download.download, channel: channel ?? policy.channel, json: Boolean(top.globals.json),
        ...(download.platform ? { platform: download.platform } : {}), ...(download.version !== undefined ? { version: download.version } : {}) });
    }
    return (await updateFromChannel(deps, { channel: channel ?? policy.channel, dryRun: flags.includes("--dry-run") })).code;
  })();
}

const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

async function updateStatus(deps: Deps, policy: UpdatePolicy, json: boolean): Promise<number> {
  const state = await readChannelState(deps);
  let url: string | undefined;
  try { url = channelBase(deps); } catch { url = undefined; }
  const window = policy.window && { start: hhmm(policy.window.start), end: hhmm(policy.window.end), timeZone: policy.window.timeZone, days: policy.window.days ?? [...DAYS] };
  const view = { version: deps.version, channel: policy.channel, url: url ?? null, auto: policy.auto, checkIntervalHours: policy.intervalMs / 3600_000,
    window: window ?? null, selfUpdate: selfUpdateBlocker(deps) ?? "allowed", state };
  if (json) { deps.out(jsonValue(view, deps) + "\n"); return 0; }
  const at = (ms?: number) => (ms === undefined ? "never" : new Date(ms).toISOString());
  deps.out([
    `hx ${deps.version}, channel ${policy.channel} at ${url ?? "(none configured)"}`,
    `automatic updates: ${policy.auto ? `on, every ${view.checkIntervalHours}h${window ? `, ${window.start}-${window.end} ${window.timeZone} on ${window.days.join(",")}` : ", any time"}` : "off"}`,
    `self-update: ${view.selfUpdate}`,
    `last check: ${at(state.checkedAt)}${state.last ? ` (${state.last.result})` : ""}`,
    `accepted: ${state.version ? `${state.version} #${state.sequence}, keyring v${state.keyring}` : "nothing yet"}`,
    ...(state.failed ? [`skipping: ${state.failed.version} #${state.failed.sequence} (${state.failed.reason})`] : []),
  ].join("\n") + "\n");
  return 0;
}

/** Both endpoints of a node-to-node transfer must share one login; otherwise ask for --as. */
function transferLogin(loginFor: (node: string) => string) {
  return (remotes: { name: string }[]) => {
    const users = [...new Set(remotes.map((p) => loginFor(p.name)))];
    if (users.length > 1) throw new HxError(`endpoints use different logins (${users.join(", ")}); pass --as <user>`, 2);
    return users[0] ?? "root";
  };
}

const local = commands.map((c) => c.name);
const selectable = commands.filter((c) => c.reach !== "local").map((c) => c.name);
export const completionTable = { local, selected: selectable };
/** Every built-in's usage and summary, for the generated command table in the CLI README. */
export const commandTable = commands.map(({ usage, summary }) => ({ usage, summary }));

/** A command's usage line and, when it has them, its details. */
function commandHelp(command: Command, deps: Deps) {
  deps.out(`usage: ${command.usage}\n`);
  if (command.details) deps.out(command.details(deps));
  else if (["ssh", "run", "cp", "sync"].includes(command.name)) deps.out(`config: ${configPath(deps)}\n`);
}

export function usage(): string {
  const rows = commands.map((c) => `  ${c.name.padEnd(11)} ${c.summary}`).join("\n");
  return `hx: one command line for the machines on your tailnet

usage:
  hx <command> [...]                        a built-in command (below)
  hx [@<node>|@all] <plugin> <action> [...] run a plugin action a host serves (no @: the one node serving it)
  hx [@<node>] <plugin>                     list a plugin's actions
  hx @<node>                                list everything a node serves
  hx @<node> version|auth|nodes             probe a node; nothing runs on it
  @a,b  @tag:<name>                         several nodes, wherever @all works (tags are Tailscale's)

commands:
${rows}

short forms (official plugins):
${SHORTHAND_USAGE.map((line) => `  ${line}`).join("\n")}

options: --json  --full  --yes (confirm changes)  --help  --max-bytes N (run)
ssh, run, cp and sync log in as the user from ${"`"}login${"`"} / ${"`"}logins${"`"} in the config file, else as you.
run through a node's exec plugin runs as that host's own account (root if the host runs as root) and says so.

more: hx help <command> | hx <plugin> <action> --help | hx plugin show <name> (offline)
`;
}

/** Short forms and client-side views of plugin commands, then plain plugin dispatch. */
function dispatchPlugin(top: Top, deps: Deps): Promise<number> {
  if (top.rest[0] === "health" && top.rest.length === 1 && (!top.selector || isGroup(top.selector))) return healthRollup(top, deps);
  const { top: expanded, preferSelf } = expand(top);
  if (expanded.rest[0] === "specs" && expanded.rest.includes("--diff")) return specsDiff(expanded, deps);
  return runPlugin(expanded, deps, preferSelf);
}

/** Commands that never start a background automatic update. */
const PASSIVE_SKIP = new Set(["update", "host", "mcp", "completion", "help"]);

/** Returns the exit code. Usage and runtime failures throw HxError. */
export async function publicMain(args: string[], deps: Deps): Promise<number> {
  let argv = args;
  if (argv[0] === "__complete") return complete(argv.slice(1), deps, completionTable);
  if (argv[0] === "host" && argv.some((arg) => arg === "--help" || arg === "-h")) {
    commandHelp(commands.find((c) => c.name === "host")!, deps);
    return 0;
  }
  if (argv[0] === "host" && ["install", "uninstall", "status"].includes(argv[1] ?? "")) {
    return hostService(deps, serviceOptions(argv.slice(1)), async (config) => {
      // The same check as `hx host --check-config`, with its output kept out of the install plan.
      await publicHostCommand({ ...deps, out: () => {} }, { ...(config ? { config } : {}), check: true });
    });
  }
  if (argv[0] === "host") return publicHostCommand(deps, publicHostOptions(argv.slice(1)));
  if (argv[0] === "__auto-update") {
    const { update: policy } = await readClientConfig(deps);
    if (argv[1] !== "--timer") return autoUpdate(deps, policy);
    // The timer hx host install --auto-update wrote: installing it is the opt-in; window and interval still hold.
    const on = { ...policy, auto: true };
    return autoDue(on, (await readChannelState(deps)).checkedAt, deps.now()) ? autoUpdate(deps, on) : 0;
  }
  // `hx --version` and `hx -V` are `hx version` (also after @node, as the other commands take it).
  const flagAt = argv[0]?.startsWith("@") ? 1 : 0;
  if (argv[flagAt] === "--version" || argv[flagAt] === "-V") argv = [...argv.slice(0, flagAt), "version", ...argv.slice(flagAt + 1)];
  const top = parseTop(argv);
  if (top.error) throw new HxError(top.error, 2);
  const [first] = top.rest;
  if (first === undefined) {
    if (top.selector) return listCommands(top, deps);
    deps.out(usage() + await privateHelp(deps, local));
    return 0;
  }
  const command = commands.find((c) => c.name === first);
  if (!command || !PASSIVE_SKIP.has(command.name)) await readClientConfig(deps).then((c) => scheduleAutoUpdate(deps, c.update), () => false);
  const own = command ? undefined : await runPrivate(argv, top, deps);
  if (own !== undefined) return own;
  if (top.globals.maxBytes !== undefined && first !== "run") throw new HxError("--max-bytes applies to run only", 2);
  if (!command) {
    try {
      return await dispatchPlugin(top, deps);
    } catch (error) {
      // A mistyped built-in command is rarely a plugin: name the likely one, whatever else went wrong first.
      const near = closest(first, commands.map((c) => c.name));
      if (near && error instanceof HxError && !/did you mean/.test(error.message)) {
        error.message += `\nhx: "${first}" is not a built-in command; did you mean "hx ${near}"?`;
      }
      throw error;
    }
  }
  if (top.globals.help && command.name !== "help") {
    commandHelp(command, deps);
    return 0;
  }
  if (top.selector && command.reach === "local") throw new HxError(`${command.name} runs on this device only; drop @${top.selector}`, 2);
  if (isGroup(top.selector) && command.reach === "node") throw new HxError(`usage: ${command.usage}`, 2);
  return command.run(top, deps);
}

if (import.meta.main) {
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") process.exit(0);
    throw error;
  });
  const argv = process.argv.slice(2);
  const stop = new AbortController();
  // Only the host runs until stopped; a client command keeps the default signal handling.
  if (argv[0] === "host") for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort());
  try {
    process.exitCode = await publicMain(argv, realDeps(stop.signal));
  } catch (error) {
    console.error("hx:", (error as Error).message);
    process.exitCode = error instanceof HxError ? error.code : 1;
  }
}
