// CLI-only: Tailscale selects the peer and OpenSSH owns the terminal and forwarding.
import { SSH_VALUE_FLAGS } from "./global-syntax.ts";
import type { Top } from "./args.ts";
import { HxError, isGroup, selectPeer, tailscaleState } from "./discovery.ts";
import { hostKeyAlias, runOnPeers, runRoute, sshCommandArgs, sshHost } from "./remote.ts";
import type { Deps } from "./types.ts";

declare const SITE_HX_SSH_USERS: string;

export const SSH_USAGE = "usage: hx ssh <node> [--root|-l <user>] [-L <forward>] [-R <forward>] [-- <command...>] (or hx @<node> ssh ...)";

const validUser = (user: string) => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*\$?$/.test(user);

function loginFor(node: string, deps: Deps): string | undefined {
  const config: unknown = JSON.parse(typeof SITE_HX_SSH_USERS === "string" ? SITE_HX_SSH_USERS : deps.env.SITE_HX_SSH_USERS ?? "{}");
  if (!config || typeof config !== "object" || !Object.hasOwn(config, node)) return;
  const user = (config as Record<string, unknown>)[node];
  if (typeof user === "string" && validUser(user)) return user;
}

function parseSsh(top: Top) {
  const args = top.rest.slice(1);
  const node = top.selector ?? args.shift();
  const invalid = () => new HxError(SSH_USAGE, 2);
  if (!node || isGroup(node) || node.startsWith("-") || top.passthrough?.length === 0 ||
      top.globals.json || top.globals.yes || top.globals.full || top.globals.maxBytes !== undefined) throw invalid();
  let user: string | undefined;
  const forwards: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--root") {
      if (user) throw invalid();
      user = "root";
      continue;
    }
    const flag = arg.slice(0, 2);
    if (!SSH_VALUE_FLAGS.includes(flag)) throw invalid();
    const value = arg.slice(2) || args[++i];
    if (!value || value.startsWith("-")) throw invalid();
    if (flag === "-l") {
      if (user || !validUser(value)) throw invalid();
      user = value;
    } else forwards.push(flag, value);
  }
  return { node, user, forwards, command: top.passthrough ?? [] };
}

export function sshCommand(top: Top, deps: Deps): Promise<number> {
  return sshSession(top, deps, (node) => loginFor(node, deps));
}

/** `defaultLogin` names the account when neither -l nor --root is given. */
export async function sshSession(top: Top, deps: Deps, defaultLogin: (node: string) => string | undefined): Promise<number> {
  if (top.globals.help) { deps.out(SSH_USAGE + "\n"); return 0; }
  const request = parseSsh(top);
  const state = await tailscaleState(deps);
  const peer = selectPeer(state.peers, request.node, (item) => item);
  if (peer.self) throw new HxError("Tailscale SSH requires a different node; use your local shell here", 2);
  if (!peer.online) throw new HxError(`@${peer.name} is offline`);
  // One command on a node without Tailscale SSH goes through its hx host, as hx run does. A terminal and port forwards
  // cannot: they stay plain OpenSSH. The exec plugin runs as the host's own account, so no login can be chosen.
  const exec = request.command.length > 0 && !request.forwards.length && (await runRoute(peer, deps)).transport === "exec";
  if (exec && request.user) throw new HxError(`@${peer.name} does not serve Tailscale SSH, so one command goes through its hx host and runs as that host's account; drop -l/--root`, 2);
  const user = exec ? "(hx host account)" : request.user ?? defaultLogin(peer.name);
  if (!user) throw new HxError(`no default SSH login for @${peer.name}; use -l <user> or --root`, 2);
  if (!state.loginUser) throw new HxError("could not identify the Tailscale account for the SSH audit");

  const alias = hostKeyAlias(peer);
  const argv = ["ssh", !request.command.length && deps.tty.stdin ? "-t" : "-T",
    "-o", `HostName=${sshHost(peer)}`, "-o", `HostKeyAlias=${alias}`,
    "-o", `StrictHostKeyChecking=${deps.tty.stdin ? "ask" : "yes"}`,
    ...(!deps.tty.stdin ? ["-o", "BatchMode=yes"] : []),
    "-o", "ConnectTimeout=8", "-o", "ExitOnForwardFailure=yes",
    "-o", "ControlPath=none", ...request.forwards, `${user}@${alias}`, ...sshCommandArgs(request.command)];
  const record = { actor: state.loginUser, node: peer.name, user, transport: exec ? "exec" : "ssh", session: crypto.randomUUID() };
  const audit = async (event: "start" | "end", result = {}) => {
    const args = deps.platform === "linux" ? ["--socket-errors=on"] : [];
    return (await deps.exec(["logger", ...args, "-t", "hx-ssh", JSON.stringify({ ...record, event, ...result })],
      { signal: deps.timeoutSignal(2_000) })).code === 0;
  };
  if (!await audit("start")) throw new HxError("could not write SSH start audit to the local system log");
  const started = deps.now();
  let exitCode: number | undefined;
  try {
    if (exec) return exitCode = await runOnPeers([peer], request.command, deps);
    exitCode = await deps.spawn(argv, { stdin: "inherit" });
    if (exitCode === 255 && peer.tailscaleSsh === false) {
      deps.err(`hx: @${peer.name} does not serve Tailscale SSH, so this went to its own sshd, which wants an SSH key. ` +
        `A terminal or port forward needs Tailscale SSH there; one command works without it: hx ssh ${peer.name} -- <command>\n`);
    }
    return exitCode;
  } finally {
    if (!await audit("end", { durationMs: Math.max(0, deps.now() - started), exitCode })) {
      deps.err("hx: could not write SSH end audit to the local system log\n");
    }
  }
}
