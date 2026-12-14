#!/usr/bin/env bun
// Public hx client: one command table, no fleet commands or names. Module commands come from the hosts.
import { readFile } from "node:fs/promises";
import { parseTop, type Top } from "./args.ts";
import { jsonValue } from "./call-result.ts";
import { realDeps } from "./deps.ts";
import { discover } from "./discovery.ts";
import { publicHostCommand, publicHostOptions } from "./host/public-host.ts";
import { detectPlatform, normalizeName, runInit, tailscaleLogin } from "./init.ts";
import { nodeReport } from "./nodes.ts";
import { resolvePeers, runOnPeers } from "./remote.ts";
import { sshSession, SSH_USAGE } from "./ssh.ts";
import { HxError, selectPeer, tailscaleState } from "./tailnet-inventory.ts";
import { transferCommand } from "./transfer.ts";
import { pluginCommand, PLUGIN_USAGE } from "./plugin-list.ts";
import type { Deps } from "./types.ts";

export { publicHostCommand };
import { complete, completionScript } from "./public/completion.ts";
import { listCommands, runModule } from "./public/dispatch.ts";
import { configPath, loginResolver, readClientConfig } from "./public/login.ts";
import { publicMcp } from "./public/mcp.ts";

/** Where a command may run: on this device only, or also probed / executed against @node (and @all). */
type Reach = "local" | "node" | "all" | "required";

interface Command {
  name: string;
  usage: string;
  summary: string;
  reach: Reach;
  run: (top: Top, deps: Deps) => Promise<number>;
}

const login = async (deps: Deps) => loginResolver(await readClientConfig(deps), deps);

function noExtras(top: Top, usage: string, allowed: string[] = []) {
  const extra = top.rest.slice(1).find((arg) => !allowed.includes(arg));
  if (extra !== undefined || top.passthrough || top.globals.yes || top.globals.full || top.globals.maxBytes !== undefined) {
    throw new HxError(`usage: ${usage}`, 2);
  }
}

const commands: Command[] = [
  { name: "help", usage: "hx help [command] | hx @<node> help", summary: "this help, a command's usage, or what a node serves", reach: "node",
    run: async (top, deps) => {
      if (top.selector) return listCommands({ ...top, rest: [] }, deps);
      const name = top.rest[1];
      if (!name) { deps.out(usage()); return 0; }
      const command = commands.find((c) => c.name === name);
      if (command) { deps.out(`usage: ${command.usage}\n`); return 0; }
      return runModule({ ...top, rest: top.rest.slice(1), globals: { ...top.globals, help: true } }, deps);
    } },
  { name: "version", usage: "hx [@<node>|@all] version [--json]", summary: "this client's version, or the hx host version a node reports", reach: "all",
    run: async (top, deps) => {
      noExtras(top, "hx [@<node>|@all] version [--json]");
      if (!top.selector) {
        deps.out(top.globals.json ? jsonValue({ version: deps.version, platform: deps.platform, arch: deps.arch }, deps) + "\n" : `hx ${deps.version} (${deps.platform}-${deps.arch})\n`);
        return 0;
      }
      const nodes = await discover(deps, top.selector === "all" ? undefined : top.selector, true);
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
  { name: "nodes", usage: "hx [@<node>|@all] nodes [--json]", summary: "tailnet nodes, hx host status, versions and modules", reach: "all",
    run: async (top, deps) => {
      noExtras(top, "hx [@<node>|@all] nodes [--json]");
      const report = nodeReport(await discover(deps, top.selector === "all" ? undefined : top.selector, true));
      deps.out((top.globals.json ? jsonValue(report.data, deps) : report.text) + "\n");
      return 0;
    } },
  { name: "plugin", usage: PLUGIN_USAGE, summary: "official plugins in this client, or installed and enabled on nodes, with versions", reach: "all",
    run: async (top, deps) => {
      noExtras(top, PLUGIN_USAGE, ["list"]);
      return pluginCommand({ ...(top.selector ? { selector: top.selector } : {}), rest: top.rest, json: Boolean(top.globals.json), direct: true }, deps);
    } },
  { name: "init", usage: "hx init [--name <device-name>] [--dry-run]", summary: "install Tailscale, name this device and sign in", reach: "local",
    run: async (top, deps) => {
      const args = top.rest.slice(1);
      let name: string | undefined;
      const rest: string[] = [];
      for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        if (arg === "--name" || arg.startsWith("--name=")) {
          const raw = arg === "--name" ? args[++i] : arg.slice(7);
          name = raw === undefined ? undefined : normalizeName(raw);
          if (!name) throw new HxError(`invalid device name ${JSON.stringify(raw ?? "")}: use 1-63 lowercase letters, digits and hyphens, not starting or ending with a hyphen`, 2);
        } else rest.push(arg);
      }
      noExtras({ ...top, rest: ["init", ...rest] }, "hx init [--name <device-name>] [--dry-run]", ["--dry-run"]);
      const platform = await detectPlatform(deps, () => readFile("/etc/os-release", "utf8"));
      return runInit({ deps, platform, login: tailscaleLogin, name, core: true }, { dryRun: rest.includes("--dry-run") });
    } },
  { name: "ssh", usage: SSH_USAGE.slice("usage: ".length) + "  (default login: config file, else your user name)", summary: "interactive Tailscale SSH session or one command", reach: "node",
    run: async (top, deps) => sshSession(top, deps, await login(deps)) },
  { name: "run", usage: "hx @<node>|@all run -- <command...>", summary: "run a command over Tailscale SSH as your login", reach: "required",
    run: async (top, deps) => {
      if (!top.selector || !top.passthrough?.length || top.rest.length !== 1 || top.globals.yes || top.globals.full) throw new HxError("usage: hx @<node>|@all run -- <command...>", 2);
      const loginFor = await login(deps);
      return runOnPeers(await resolvePeers(top.selector, deps), top.passthrough, deps,
        { json: top.selector === "all" && top.globals.json, maxBytes: top.globals.maxBytes, login: (peer) => loginFor(peer.name) });
    } },
  { name: "cp", usage: "hx cp <src> <dst> [--as <user>] [--checksum]   (paths may be @node:/path)", summary: "copy a file or directory between this device and nodes", reach: "local",
    run: async (top, deps) => transferCommand("cp", top, deps, transferLogin(await login(deps))) },
  { name: "sync", usage: "hx sync <src> <dst> [--as <user>] [--checksum] [--dry-run] [--delete --yes] [--watch]", summary: "sync a directory between this device and nodes", reach: "local",
    run: async (top, deps) => transferCommand("sync", top, deps, transferLogin(await login(deps))) },
  { name: "completion", usage: "hx completion <bash|zsh|fish>", summary: "print a shell completion script", reach: "local",
    run: async (top, deps) => {
      const [, shell, ...extra] = top.rest;
      if (!shell || extra.length) throw new HxError("usage: hx completion <bash|zsh|fish>", 2);
      deps.out(completionScript(shell));
      return 0;
    } },
  { name: "host", usage: "hx host [--config <file>] [--check-config]", summary: "serve this machine's plugins and modules to your tailnet devices (Linux)", reach: "local",
    // Parsed from raw argv in publicMain: host flags are not client globals.
    run: () => { throw new HxError("usage: hx host [--config <file>] [--check-config]", 2); } },
  { name: "mcp", usage: "hx mcp [--allow-run]", summary: "serve nodes, disk and module tools over MCP stdio (run only with --allow-run)", reach: "local",
    run: async (top, deps) => {
      noExtras(top, "hx mcp [--allow-run]", ["--allow-run"]);
      if (top.globals.json) throw new HxError("usage: hx mcp [--allow-run]", 2);
      return publicMcp(deps, { allowRun: top.rest.includes("--allow-run"), login: await login(deps) });
    } },
];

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

export function usage(): string {
  const rows = commands.map((c) => `  ${c.name.padEnd(11)} ${c.summary}`).join("\n");
  return `hx: one command line for the machines on your tailnet

usage:
  hx <command> [...]                        a built-in command (below)
  hx [@<node>|@all] <module> <action> [...] run a module action a host serves (no @: the one node serving it)
  hx [@<node>] <module>                     list a module's actions
  hx @<node>                                list everything a node serves
  hx @<node> version|auth|nodes             probe a node; nothing runs on it

commands:
${rows}

options: --json  --full  --yes (confirm changes)  --help  --max-bytes N (run)
ssh, run, cp and sync log in as the user from ${"`"}login${"`"} / ${"`"}logins${"`"} in the config file, else as you.
`;
}

/** Returns the exit code. Usage and runtime failures throw HxError. */
export async function publicMain(argv: string[], deps: Deps): Promise<number> {
  if (argv[0] === "__complete") return complete(argv.slice(1), deps, completionTable);
  if (argv[0] === "host") return publicHostCommand(deps, publicHostOptions(argv.slice(1)));
  const top = parseTop(argv);
  if (top.error) throw new HxError(top.error, 2);
  const [first] = top.rest;
  if (first === undefined) {
    if (top.selector) return listCommands(top, deps);
    deps.out(usage());
    return 0;
  }
  if (top.globals.maxBytes !== undefined && first !== "run") throw new HxError("--max-bytes applies to run only", 2);
  const command = commands.find((c) => c.name === first);
  if (!command) return runModule(top, deps);
  if (top.globals.help && command.name !== "help") {
    deps.out(`usage: ${command.usage}\n`);
    if (command.name === "mcp" || command.name === "ssh" || command.name === "run" || command.name === "cp" || command.name === "sync") {
      deps.out(`config: ${configPath(deps)}\n`);
    }
    return 0;
  }
  if (top.selector && command.reach === "local") throw new HxError(`${command.name} runs on this device only; drop @${top.selector}`, 2);
  if (top.selector === "all" && command.reach === "node") throw new HxError(`usage: ${command.usage}`, 2);
  return command.run(top, deps);
}

if (import.meta.main) {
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
