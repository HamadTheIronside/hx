// `hx host install | uninstall | status` in the public build: run `hx host` at boot as a systemd service (Linux; on
// macOS a launchd agent of your login, see launchd.ts).
// The unit runs as a dedicated system user (`hx`) when tailscaled's socket lets any local user ask whois (the
// gate's only need), else as root. A dedicated install first proves, as that user, that it can run this hx and
// read the config and its plugins (`--check-config`), so a file only you can read fails here, not at boot.
// The unit is `WantedBy=multi-user.target` and enabled, so it comes back after a reboot. Install refuses to
// replace a unit it did not write (the fleet's `hx init` writes the same name).
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { HxError } from "../discovery.ts";
import { isRuntime } from "../init.ts";
import { shQuote } from "../remote.ts";
import { selfUpdateBlocker } from "../update-channel/apply.ts";
import type { Deps } from "../types.ts";
import { TAILSCALED_SOCKET } from "./localapi.ts";
import { HOST_SERVICE, UNIT_PATH, writeFileCommand } from "./service.ts";
import { agentService, realAgentIO, type AgentIO } from "./launchd.ts";

export const SERVICE_USER = "hx";
export const STATE_DIR = "/var/lib/hx";
/**
 * The dedicated user's environment: state under /var/lib/hx, and without --config the same system-wide file
 * root reads (/etc/hx/host.json, which `sudo hx plugin enable` edits).
 */
const SERVICE_ENV = [`HOME=${STATE_DIR}`, "XDG_STATE_HOME=/var/lib", "XDG_CONFIG_HOME=/etc"];
export const MARKER = "# Written by hx host install; remove with: hx host uninstall";
/** The passwd comment of a user install created; only such a user is removed by `uninstall --purge`. */
export const USER_COMMENT = "hx host (created by hx host install)";

export const UPDATE_UNIT = "hx-host-update";
export const UPDATE_SERVICE_PATH = `/etc/systemd/system/${UPDATE_UNIT}.service`;
export const UPDATE_TIMER_PATH = `/etc/systemd/system/${UPDATE_UNIT}.timer`;

export const SERVICE_USAGE = "hx host install [--config <file>] [--user <name>] [--auto-update] [--dry-run] | hx host uninstall [--purge] [--dry-run] | hx host status [--json]";

export type ServiceOptions =
  | { action: "install"; config?: string; user?: string; autoUpdate: boolean; dryRun: boolean }
  | { action: "uninstall"; purge: boolean; dryRun: boolean }
  | { action: "status"; json: boolean };

export function serviceOptions(args: string[]): ServiceOptions {
  const [action, ...rest] = args;
  const usage = () => new HxError(`usage: ${SERVICE_USAGE}`, 2);
  const flags = new Set<string>();
  const values: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if ((arg === "--config" || arg === "--user") && action === "install" && !(arg in values)) {
      const value = rest[++i];
      if (!value || value.startsWith("-")) throw usage();
      values[arg] = value;
    } else if (!flags.has(arg) && ((arg === "--dry-run" && action !== "status") || (arg === "--purge" && action === "uninstall") || (arg === "--json" && action === "status") || (arg === "--auto-update" && action === "install"))) {
      flags.add(arg);
    } else throw usage();
  }
  if (action === "install") {
    const user = values["--user"];
    if (user !== undefined && !/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) throw new HxError(`--user ${JSON.stringify(user)}: not a valid user name`, 2);
    return { action, ...(values["--config"] ? { config: resolve(values["--config"]) } : {}), ...(user ? { user } : {}), autoUpdate: flags.has("--auto-update"), dryRun: flags.has("--dry-run") };
  }
  if (action === "uninstall") return { action, purge: flags.has("--purge"), dryRun: flags.has("--dry-run") };
  if (action === "status") return { action, json: flags.has("--json") };
  throw usage();
}

/** What install needs from the machine beyond `deps.exec`. Tests pass a fake. */
export interface ServiceIO {
  /** A unit file's text (the host service's by default), undefined when there is none. */
  readUnit: (path?: string) => Promise<string | undefined>;
  /** Permission bits of tailscaled's socket, undefined when it does not exist. */
  socketMode: () => Promise<number | undefined>;
}

export const realServiceIO: ServiceIO = {
  readUnit: (path = UNIT_PATH) => readFile(path, "utf8").catch(() => undefined),
  socketMode: async () => { const s = await stat(TAILSCALED_SOCKET).catch(() => undefined); return s ? s.mode & 0o777 : undefined; },
};

/** One ExecStart word: `%` and `$` are systemd specifiers; anything but a plain path is double-quoted. */
export function systemdWord(word: string): string {
  if (/[\n\r\0]/.test(word)) throw new HxError(`cannot put ${JSON.stringify(word)} in a systemd unit`, 2);
  const escaped = word.replace(/%/g, "%%").replace(/\$/g, "$$$$");
  return /^[A-Za-z0-9_@%$+=:,./-]+$/.test(escaped) ? escaped : `"${escaped.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export interface UnitSpec {
  /** The program and its leading arguments: the hx binary, or the runtime and the bundle. */
  command: string[];
  config?: string;
  /** undefined: root. */
  user?: string;
}

export function hostUnit(spec: UnitSpec): string {
  const exec = [...spec.command, "host", ...(spec.config ? ["--config", spec.config] : [])].map(systemdWord).join(" ");
  const sandbox = spec.user ? `User=${spec.user}
Group=${spec.user}
StateDirectory=hx
Environment=${SERVICE_ENV.join(" ")}
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=yes
` : "";
  return `${MARKER}
[Unit]
Description=hx host: this machine's plugins for your tailnet devices
After=network-online.target tailscaled.service
Wants=network-online.target tailscaled.service

[Service]
ExecStart=${exec}
${sandbox}Restart=on-failure
RestartSec=5
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
`;
}

/**
 * `--auto-update`: root checks the signed channel hourly. Channel, window and check interval come from the
 * system-wide client config (/etc/hx/config.json); installing the timer is the opt-in, so `update.auto` is not needed.
 */
export function updateUnits(command: string[]): [path: string, text: string][] {
  return [
    [UPDATE_SERVICE_PATH, `${MARKER}
[Unit]
Description=hx: install newer signed releases for the hx host
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
Environment=XDG_CONFIG_HOME=/etc
ExecStart=${[...command, "__auto-update", "--timer"].map(systemdWord).join(" ")}
`],
    [UPDATE_TIMER_PATH, `${MARKER}
[Unit]
Description=hx: check for hx releases

[Timer]
OnCalendar=hourly
RandomizedDelaySec=15m
Persistent=true

[Install]
WantedBy=timers.target
`],
  ];
}

/** What is installed, read back from the unit file. */
export function parseUnit(text: string) {
  const line = (key: string) => text.split("\n").find(l => l.startsWith(`${key}=`))?.slice(key.length + 1);
  return { ours: text.startsWith(MARKER), user: line("User") ?? "root", exec: line("ExecStart") ?? "" };
}

/** How to run this hx from a unit: the compiled binary, or the runtime with the bundle (the launcher when there is one). */
export function selfCommand(deps: Deps): string[] {
  if (deps.bundlePath) return deps.launcher ? [deps.launcher] : [deps.execPath, resolve(deps.bundlePath)];
  if (isRuntime(deps.execPath)) throw new HxError("not running from a compiled hx binary or the hx bundle; install hx first", 2);
  return [deps.execPath];
}

/** The user's passwd entry (its comment field), undefined when there is no such user. */
async function passwd(deps: Deps, name: string): Promise<{ comment: string } | undefined> {
  const r = await deps.exec(["getent", "passwd", name]);
  return r.code === 0 && r.stdout.trim() ? { comment: r.stdout.trim().split(":")[4] ?? "" } : undefined;
}

const show = (argv: string[]) => argv.map(shQuote).join(" ");

async function runAll(deps: Deps, commands: string[][]) {
  for (const argv of commands) {
    deps.out(`+ ${show(argv)}\n`);
    const r = await deps.exec(argv);
    if (r.code !== 0) throw new HxError(`failed (exit ${r.code}): ${show(argv)}${r.stderr.trim() ? `\n${r.stderr.trim()}` : ""}`, 1);
  }
}

/** `checkConfig` validates the config in this process (the same check as `hx host --check-config`). */
export async function hostService(deps: Deps, options: ServiceOptions, checkConfig: (config?: string) => Promise<void>, io: ServiceIO = realServiceIO, agentIO: AgentIO = realAgentIO): Promise<number> {
  const blocker = options.action === "install" && options.autoUpdate ? selfUpdateBlocker(deps) : undefined;
  if (blocker) throw new HxError(`--auto-update: ${blocker}`, 2);
  if (deps.platform === "darwin") return agentService(deps, options, () => selfCommand(deps), checkConfig, agentIO);
  if (deps.platform !== "linux") throw new HxError("hx host runs on Linux and macOS", 2);
  if (options.action === "status") return status(deps, options.json, io);
  if (!options.dryRun && !deps.isRoot) throw new HxError(`hx host ${options.action} changes system services; run it as root (sudo), or add --dry-run to see the plan`, 2);
  return options.action === "install" ? install(deps, options, checkConfig, io) : uninstall(deps, options, io);
}

async function install(deps: Deps, options: Extract<ServiceOptions, { action: "install" }>, checkConfig: (config?: string) => Promise<void>, io: ServiceIO) {
  const existing = await io.readUnit();
  if (existing !== undefined && !parseUnit(existing).ours) {
    throw new HxError(`${UNIT_PATH} exists and was not written by hx host install (the fleet's hx init writes the same unit); leave it, or remove it first`, 2);
  }
  await checkConfig(options.config);
  const command = selfCommand(deps);
  const timers = options.autoUpdate ? updateUnits(command) : [];
  for (const [path] of timers) {
    const text = await io.readUnit(path);
    if (text !== undefined && !text.startsWith(MARKER)) throw new HxError(`${path} exists and was not written by hx host install; leave it, or remove it first`, 2);
  }

  // A dedicated user needs nothing from tailscaled but status and whois, which its socket serves to any local
  // user when it is world read-write (the default). Otherwise only root can ask, so the host runs as root.
  const mode = await io.socketMode();
  const socketOpen = mode !== undefined && (mode & 0o006) === 0o006;
  let user = options.user === "root" ? undefined : options.user;
  const notes: string[] = [];
  if (!options.user) {
    if (socketOpen) user = SERVICE_USER;
    else notes.push(`${TAILSCALED_SOCKET} ${mode === undefined ? "does not exist (is Tailscale installed?)" : `is not open to other users (mode ${mode.toString(8)})`}; the host runs as root`);
  } else if (user && !socketOpen) {
    throw new HxError(`--user ${user}: ${TAILSCALED_SOCKET} is not open to other users, so only root can check callers; omit --user`, 2);
  }
  const exists = user ? (await passwd(deps, user)) !== undefined : true;
  if (user && !exists && options.user) throw new HxError(`--user ${user}: no such user`, 2);
  const unit = hostUnit({ command, ...(options.config ? { config: options.config } : {}), ...(user ? { user } : {}) });
  const hostArgs = [...command, "host", ...(options.config ? ["--config", options.config] : []), "--check-config"];

  const prepare: string[][] = [];
  if (user && !exists) prepare.push(["useradd", "--system", "--user-group", "--no-create-home", "--home-dir", STATE_DIR, "--shell", "/usr/sbin/nologin", "--comment", USER_COMMENT, user]);
  const probe = user ? [["runuser", "-u", user, "--", "env", ...SERVICE_ENV, ...hostArgs]] : [];
  const apply = [writeFileCommand(UNIT_PATH, unit), ["systemctl", "daemon-reload"], ["systemctl", "enable", `${HOST_SERVICE}.service`], ["systemctl", "restart", `${HOST_SERVICE}.service`]];
  const schedule = timers.length ? [...timers.map(([path, text]) => writeFileCommand(path, text)), ["systemctl", "daemon-reload"], ["systemctl", "enable", "--now", `${UPDATE_UNIT}.timer`]] : [];
  const commands = [...prepare, ...probe, ...apply, ...schedule];

  deps.out(`hx host service: ${UNIT_PATH}, runs as ${user ?? "root"}, ${options.config ? `config ${options.config}` : "read-only preset (no config)"}\n`);
  for (const note of notes) deps.out(`note: ${note}\n`);
  if (options.dryRun) {
    deps.out(`\n${[unit, ...timers.map(([, text]) => text)].join("\n")}\ncommands (as root):\n${commands.map(c => `  ${show(c)}\n`).join("")}`);
    return 0;
  }
  await runAll(deps, prepare);
  try { await runAll(deps, probe); }
  catch (error) {
    if (prepare.length) await deps.exec(["userdel", user!]); // the user exists for this host only; nothing was installed
    throw new HxError(`${(error as Error).message}\n${user} cannot run this hx or read its config and plugin files; make them readable by ${user} (outside a private home), or pass --user root. Nothing was installed.`, 1);
  }
  await runAll(deps, apply);
  await runAll(deps, schedule);
  if (schedule.length) deps.out(`${UPDATE_UNIT}.timer checks for signed releases hourly (channel and window: /etc/hx/config.json)\n`);
  const enabled = (await deps.exec(["systemctl", "is-enabled", `${HOST_SERVICE}.service`])).stdout.trim();
  const active = (await deps.exec(["systemctl", "is-active", `${HOST_SERVICE}.service`])).stdout.trim();
  deps.out(`${HOST_SERVICE}.service ${enabled || "?"}, ${active || "?"}; starts at boot. Check with: hx host status\n`);
  return enabled === "enabled" && active === "active" ? 0 : 1;
}

async function uninstall(deps: Deps, options: Extract<ServiceOptions, { action: "uninstall" }>, io: ServiceIO) {
  const text = await io.readUnit();
  const timer = (await io.readUnit(UPDATE_TIMER_PATH))?.startsWith(MARKER);
  const removeTimer = timer ? [["systemctl", "disable", "--now", `${UPDATE_UNIT}.timer`], ["rm", "-f", UPDATE_TIMER_PATH], ["rm", "-f", UPDATE_SERVICE_PATH]] : [];
  if (text === undefined) { deps.out(`${HOST_SERVICE}.service is not installed\n`); return 0; }
  const unit = parseUnit(text);
  if (!unit.ours) throw new HxError(`${UNIT_PATH} was not written by hx host install; not removing it`, 2);
  const commands: string[][] = [...removeTimer, ["systemctl", "disable", "--now", `${HOST_SERVICE}.service`], ["rm", "-f", UNIT_PATH], ["systemctl", "daemon-reload"]];
  if (options.purge) {
    commands.push(["rm", "-rf", STATE_DIR]);
    if (unit.user !== "root" && (await passwd(deps, unit.user))?.comment === USER_COMMENT) commands.push(["userdel", unit.user]);
  }
  if (options.dryRun) { deps.out(`commands (as root):\n${commands.map(c => `  ${show(c)}\n`).join("")}`); return 0; }
  await runAll(deps, commands);
  const created = unit.user !== "root" && (await passwd(deps, unit.user))?.comment === USER_COMMENT;
  deps.out(`removed ${HOST_SERVICE}.service${options.purge ? "" : `; kept ${STATE_DIR}${created ? ` and user ${unit.user}` : ""} (--purge removes them)`}\n`);
  return 0;
}

async function status(deps: Deps, json: boolean, io: ServiceIO) {
  const text = await io.readUnit();
  const unit = text === undefined ? undefined : parseUnit(text);
  const query = async (verb: string) => (await deps.exec(["systemctl", verb, `${HOST_SERVICE}.service`])).stdout.trim() || "unknown";
  const autoUpdate = (await io.readUnit(UPDATE_TIMER_PATH)) !== undefined &&
    (await deps.exec(["systemctl", "is-enabled", `${UPDATE_UNIT}.timer`])).stdout.trim() === "enabled";
  const view = unit
    ? { installed: true, managed: unit.ours, user: unit.user, exec: unit.exec, enabled: await query("is-enabled"), active: await query("is-active"), autoUpdate }
    : { installed: false };
  if (json) deps.out(JSON.stringify(view) + "\n");
  else if (!unit) deps.out(`${HOST_SERVICE}.service is not installed (hx host install)\n`);
  else {
    deps.out(`${HOST_SERVICE}.service${unit.ours ? "" : " (not written by hx host install)"}\n  enabled  ${"enabled" in view ? view.enabled : ""}\n  active   ${"active" in view ? view.active : ""}\n  user     ${unit.user}\n  command  ${unit.exec}\n  updates  ${autoUpdate ? `${UPDATE_UNIT}.timer` : "manual (hx update)"}\n`);
  }
  return "active" in view && view.active === "active" && view.enabled === "enabled" ? 0 : 3;
}
