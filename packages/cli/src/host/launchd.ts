// `hx host install | uninstall | status` on macOS: run `hx host` as a launchd agent of your login (gui/<uid>).
// An agent, not a root LaunchDaemon: the Tailscale app runs in your login session, so a host started before login
// would have no tailnet to serve, and the agent needs no sudo. It starts at login and launchd restarts it when it
// fails. Install refuses to replace a plist it did not write.
import { join } from "node:path";
import { HxError } from "../discovery.ts";
import { shQuote } from "../remote.ts";
import type { Deps } from "../types.ts";
import { hostConfigPath } from "./config-file.ts";
import type { ServiceOptions } from "./host-service.ts";

export const AGENT_LABEL = "hx-host";
const UPDATE_LABEL = `${AGENT_LABEL}-update`;
export const AGENT_MARKER = "<!-- Written by hx host install; remove with: hx host uninstall -->";
/** Homebrew's prefixes ahead of launchd's default PATH, for the tools plugins run (git, sops). */
const AGENT_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

export const agentPath = (homedir: string, label = AGENT_LABEL) => join(homedir, "Library/LaunchAgents", `${label}.plist`);
export const agentLog = (homedir: string, label = AGENT_LABEL) => join(homedir, "Library/Logs", `${label}.log`);

/** What the agent needs from the machine beyond `deps.exec`. Tests pass a fake. */
export interface AgentIO {
  /** The plist's text, undefined when there is none. */
  read: (path: string) => Promise<string | undefined>;
}

export const realAgentIO: AgentIO = { read: path => Bun.file(path).text().catch(() => undefined) };

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unxml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

export interface AgentSpec {
  /** The program and its leading arguments: the hx binary, or the runtime and the bundle. */
  command: string[];
  config?: string;
  log: string;
  updater?: boolean;
  /** XDG directories of the installing shell, so the agent reads the same config and writes the same state. */
  env: Readonly<Record<string, string>>;
}

export function agentPlist(spec: AgentSpec): string {
  if ([...spec.command, spec.config ?? "", spec.log, ...Object.values(spec.env)].some(w => /[\0\r\n]/.test(w))) {
    throw new HxError("cannot put a line break in a launchd agent", 2);
  }
  const args = spec.updater ? [...spec.command, "__auto-update", "--timer"] : [...spec.command, "host", ...(spec.config ? ["--config", spec.config] : [])];
  const env = { PATH: AGENT_PATH, ...spec.env };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
${AGENT_MARKER}
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${spec.updater ? UPDATE_LABEL : AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map(a => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>`).join("\n")}
  </dict>
${spec.updater ? `  <key>StartInterval</key>
  <integer>3600</integer>` : `  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>5</integer>`}
  <key>StandardOutPath</key>
  <string>${xml(spec.log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(spec.log)}</string>
</dict>
</plist>
`;
}

/** What is installed, read back from a plist this command wrote. */
export function parseAgent(text: string) {
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1] ?? "";
  const args = [...array.matchAll(/<string>([\s\S]*?)<\/string>/g)].map(m => unxml(m[1]!));
  const host = args.indexOf("host");
  const flag = args.indexOf("--config", host);
  return { ours: text.includes(AGENT_MARKER), args, program: args[0] ?? "", ...(flag > host && args[flag + 1] ? { config: args[flag + 1]! } : {}) };
}

/** `launchctl print` of the agent: loaded at all, and running with a pid. */
export function parsePrint(code: number, stdout: string) {
  const state = /^\s*state = (.+)$/m.exec(stdout)?.[1]?.trim();
  const pid = /^\s*pid = (\d+)/m.exec(stdout)?.[1];
  // Right after a (re)start launchd may still say xpcproxy (its spawn trampoline) while the pid is already the job's.
  return { loaded: code === 0, running: code === 0 && (state === "running" || (state === "xpcproxy" && !!pid)), ...(pid ? { pid: Number(pid) } : {}), ...(code === 0 && state ? { state } : {}) };
}

const show = (argv: string[]) => argv.map(shQuote).join(" ");

async function uid(deps: Deps) {
  const r = await deps.exec(["id", "-u"]);
  const id = r.stdout.trim();
  if (r.code !== 0 || !/^\d+$/.test(id)) throw new HxError("could not read your user id (id -u)", 1);
  return id;
}

async function runAll(deps: Deps, commands: string[][]) {
  for (const argv of commands) {
    deps.out(`+ ${show(argv)}\n`);
    const r = await deps.exec(argv);
    if (r.code !== 0) throw new HxError(`failed (exit ${r.code}): ${show(argv)}${r.stderr.trim() ? `\n${r.stderr.trim()}` : ""}`, 1);
  }
}

/** The agent this login starts: the program it runs and the config it reads. undefined when none is loaded. */
export async function bootAgent(deps: Deps, io: AgentIO = realAgentIO): Promise<{ program: string; config: string; target: string } | undefined> {
  const text = await io.read(agentPath(deps.homedir));
  if (text === undefined) return undefined;
  const target = `gui/${await uid(deps)}/${AGENT_LABEL}`;
  if ((await deps.exec(["launchctl", "print", target])).code !== 0) return undefined;
  const agent = parseAgent(text);
  return { program: agent.program, config: agent.config ?? hostConfigPath(deps), target };
}

/** Restart the agent when this login runs it. Never throws: false means it is loaded and still runs the old code or config. */
export async function restartAgent(deps: Deps, io: AgentIO = realAgentIO): Promise<boolean> {
  const agent = await bootAgent(deps, io).catch(() => undefined);
  if (!agent) return true;
  const code = (await deps.exec(["launchctl", "kickstart", "-k", agent.target])).code;
  if (code === 0) deps.out(`restarted ${AGENT_LABEL}\n`);
  else deps.err(`hx: could not restart ${AGENT_LABEL} (exit ${code}); run: launchctl kickstart -k ${agent.target}\n`);
  return code === 0;
}

export async function agentService(deps: Deps, options: ServiceOptions, command: () => string[], checkConfig: (config?: string) => Promise<void>, io: AgentIO = realAgentIO): Promise<number> {
  if (options.action === "status") return status(deps, options.json, io);
  if (deps.isRoot) throw new HxError(`on macOS hx host ${options.action} manages a launchd agent of your login; run it without sudo`, 2);
  if (options.action === "install") {
    if (options.user) {
      const login = await deps.exec(["id", "-un"]);
      if (login.code !== 0 || !login.stdout.trim()) throw new HxError("could not read your login (id -un)", 1);
      const name = login.stdout.trim();
      if (options.user !== name) throw new HxError(`--user: on macOS the agent runs as your login (${name}). Sign in as ${options.user} to install it there.`, 2);
      deps.out(`--user ${name}: launchd already runs this agent as your login. No account change needed.\n`);
    }
    return install(deps, options, command, checkConfig, io);
  }
  return uninstall(deps, options, io);
}

async function install(deps: Deps, options: Extract<ServiceOptions, { action: "install" }>, command: () => string[], checkConfig: (config?: string) => Promise<void>, io: AgentIO) {
  const path = agentPath(deps.homedir);
  const existing = await io.read(path);
  if (existing !== undefined && !parseAgent(existing).ours) {
    throw new HxError(`${path} exists and was not written by hx host install; leave it, or remove it first`, 2);
  }
  await checkConfig(options.config);
  const env = Object.fromEntries((["XDG_CONFIG_HOME", "XDG_STATE_HOME"] as const).flatMap(k => deps.env[k] ? [[k, deps.env[k]!]] : []));
  const log = agentLog(deps.homedir);
  const program = command();
  const plist = agentPlist({ command: program, ...(options.config ? { config: options.config } : {}), log, env });
  const domain = `gui/${await uid(deps)}`;
  const target = `${domain}/${AGENT_LABEL}`;
  const dir = join(deps.homedir, "Library/LaunchAgents");
  const write = (file: string, text: string) => ["sh", "-c", `mkdir -p ${shQuote(dir)} && printf %s ${shQuote(text)} > ${shQuote(`${file}.new`)} && mv -f ${shQuote(`${file}.new`)} ${shQuote(file)}`];
  const apply: string[][] = [];
  if (existing !== undefined && (await print(deps, target))[0] === 0) apply.push(["launchctl", "bootout", target]);
  apply.push(write(path, plist), ["launchctl", "bootstrap", domain, path], ["launchctl", "kickstart", "-p", target]);
  if (options.autoUpdate) {
    const file = agentPath(deps.homedir, UPDATE_LABEL);
    const previous = await io.read(file);
    const updateTarget = `${domain}/${UPDATE_LABEL}`;
    const loaded = (await print(deps, updateTarget))[0] === 0;
    if (previous === undefined ? loaded : !parseAgent(previous).ours) {
      throw new HxError(`${UPDATE_LABEL} already exists and is not managed by hx host install`, 2);
    }
    const updater = agentPlist({ updater: true, command: program, log: agentLog(deps.homedir, UPDATE_LABEL),
      env: deps.env.HX_CONFIG ? { ...env, HX_CONFIG: deps.env.HX_CONFIG } : env });
    if (loaded) apply.push(["launchctl", "bootout", updateTarget]);
    apply.push(write(file, updater), ["launchctl", "bootstrap", domain, file]);
    deps.out(`${UPDATE_LABEL} checks for signed updates hourly while logged in. Log: ${agentLog(deps.homedir, UPDATE_LABEL)}\n`);
  }

  deps.out(`hx host agent: ${path}, runs as you (${domain}) from login, ${options.config ? `config ${options.config}` : `config ${hostConfigPath(deps)} if present, else the read-only preset`}; log ${log}\n`);
  if (options.dryRun) {
    deps.out(`\n${plist}\ncommands (as you):\n${apply.map(c => `  ${show(c)}\n`).join("")}`);
    return 0;
  }
  await runAll(deps, apply);
  const state = parsePrint(...await print(deps, target));
  deps.out(`${AGENT_LABEL} ${state.loaded ? "loaded" : "not loaded"}, ${state.running ? `running (pid ${state.pid ?? "?"})` : `not running${state.state ? ` (launchd: ${state.state})` : ""}`}; starts at login. Check with: hx host status\n`);
  return state.loaded && state.running ? 0 : 1;
}

async function print(deps: Deps, target: string): Promise<[number, string]> {
  const r = await deps.exec(["launchctl", "print", target]);
  return [r.code, r.stdout];
}

async function uninstall(deps: Deps, options: Extract<ServiceOptions, { action: "uninstall" }>, io: AgentIO) {
  const commands: string[][] = [];
  const domain = `gui/${await uid(deps)}`;
  for (const label of [UPDATE_LABEL, AGENT_LABEL]) {
    const path = agentPath(deps.homedir, label);
    const text = await io.read(path);
    if (text === undefined) continue;
    if (!parseAgent(text).ours) {
      if (label === UPDATE_LABEL) continue;
      throw new HxError(`${path} was not written by hx host install; not removing it`, 2);
    }
    const target = `${domain}/${label}`;
    if ((await print(deps, target))[0] === 0) commands.push(["launchctl", "bootout", target]);
    commands.push(["rm", "-f", path]);
    if (options.purge) commands.push(["rm", "-f", agentLog(deps.homedir, label)]);
  }
  if (!commands.length) { deps.out(`${AGENT_LABEL} is not installed\n`); return 0; }
  if (options.dryRun) { deps.out(`commands (as you):\n${commands.map(c => `  ${show(c)}\n`).join("")}`); return 0; }
  await runAll(deps, commands);
  deps.out(`removed ${AGENT_LABEL}${options.purge ? "" : `; kept ${agentLog(deps.homedir)} (--purge removes it)`}\n`);
  return 0;
}

async function status(deps: Deps, json: boolean, io: AgentIO) {
  const path = agentPath(deps.homedir);
  const text = await io.read(path);
  const agent = text === undefined ? undefined : parseAgent(text);
  const state = agent ? parsePrint(...await print(deps, `gui/${await uid(deps)}/${AGENT_LABEL}`)) : undefined;
  const updater = await io.read(agentPath(deps.homedir, UPDATE_LABEL));
  const scheduled = updater !== undefined && parseAgent(updater).ours;
  const autoUpdate = scheduled && (await print(deps, `gui/${await uid(deps)}/${UPDATE_LABEL}`))[0] === 0;
  const user = deps.env.USER || deps.homedir.split("/").pop() || "?";
  const view = agent && state
    ? { installed: true, managed: agent.ours, user, exec: agent.args.join(" "), enabled: state.loaded ? "enabled" : "disabled",
      active: state.running ? "active" : "inactive", autoUpdate }
    : { installed: false };
  if (json) deps.out(JSON.stringify(view) + "\n");
  else if (!agent || !state) deps.out(`${AGENT_LABEL} launchd agent is not installed (hx host install)\n`);
  else {
    deps.out(`${AGENT_LABEL} launchd agent${agent.ours ? "" : " (not written by hx host install)"}\n  plist    ${path}\n  loaded   ${state.loaded ? "yes" : "no"}\n  running  ${state.running ? `yes (pid ${state.pid ?? "?"})` : "no"}\n  user     ${user}\n  command  ${agent.args.join(" ")}\n  log      ${agentLog(deps.homedir)}\n  updates  ${autoUpdate ? `${UPDATE_LABEL} (hourly)` : scheduled ? `${UPDATE_LABEL} (not loaded)` : "manual (hx update)"}\n`);
  }
  return state?.loaded && state.running ? 0 : 3;
}
