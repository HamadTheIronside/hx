// The "this device" half of `hx health`: what is wrong here and the line that fixes it. It only reads: no plugin
// file is imported, nothing is sent to the update channel and nothing is changed.
import { access, constants, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { cacheDir } from "../cache.ts";
import { enablePlugins } from "../host/config.ts";
import { hostConfigPath, readHostConfigFile, SYSTEM_HOST_CONFIG, type HostConfigFile } from "../host/config-file.ts";
import { officialPlugins, readOnlyPreset } from "../host/plugins.ts";
import { parseUnit } from "../host/host-service.ts";
import { HOST_SERVICE } from "../host/service.ts";
import { isOfficialPlugin, noDefaultsHint } from "../plugin-names.ts";
import { shQuote } from "../remote.ts";
import { MAC_APP_CLI, type TailscaleState } from "../tailnet-inventory.ts";
import type { Deps, NodeInfo } from "../types.ts";
import { channelBase, readChannelState, selfUpdateBlocker } from "../update-channel/apply.ts";
import { operationsOf } from "./dispatch.ts";
import { configPath, readClientConfig } from "./login.ts";

export type DeviceStatus = "ok" | "warn" | "fail";
export interface DeviceCheck {
  check: "tailscale" | "host config" | "plugins" | "update channel" | "permissions";
  status: DeviceStatus;
  detail: string;
  /** Commands or edits that clear the problem. */
  fix: string[];
}

export interface DoctorInput {
  /** This tailnet's inventory, or why Tailscale could not give one. */
  tailscale: TailscaleState | { error: string };
  nodes: NodeInfo[];
  /** Whether any node answered `health check`. */
  healthServed: boolean;
}

interface Issue { status: "warn" | "fail"; detail: string; fix: string }

function result(check: DeviceCheck["check"], fine: string, issues: Issue[]): DeviceCheck {
  if (!issues.length) return { check, status: "ok", detail: fine, fix: [] };
  return { check, status: issues.some((i) => i.status === "fail") ? "fail" : "warn",
    detail: issues.map((i) => i.detail).join("; "), fix: [...new Set(issues.map((i) => i.fix))] };
}

function tailscaleCheck(input: DoctorInput, deps: Deps): DeviceCheck {
  const state = input.tailscale;
  if (!("error" in state)) {
    const self = state.peers.find((p) => p.self);
    return result("tailscale", `connected as ${self?.name ?? "?"}${state.loginUser ? ` (${state.loginUser})` : ""}`, []);
  }
  const { error } = state;
  const fix = error.includes("HX_TAILNET_PROXY") ? "fix or unset HX_TAILNET_PROXY"
    : error.includes("HX_TAILSCALE_STATUS_FILE") ? "fix or unset HX_TAILSCALE_STATUS_FILE"
    : error.includes("not installed") || error.includes("NeedsLogin") ? "hx init"
    : error.includes("is Stopped") ? "sudo tailscale up"
    : deps.platform === "darwin" ? `brew services start tailscale (or open the Tailscale app; its CLI is ${MAC_APP_CLI})`
    : "sudo systemctl enable --now tailscaled && sudo tailscale up";
  return result("tailscale", "", [{ status: "fail", detail: error, fix }]);
}

/** `ours`: written by `hx host install`, so without a config it serves the read-only preset. */
interface Service { config: string; ours: boolean; enabled: boolean; active: boolean }

/** The installed hx-host unit, read through systemd; undefined when there is none. */
async function hostServiceState(deps: Deps): Promise<Service | undefined> {
  const unit = await deps.exec(["systemctl", "cat", `${HOST_SERVICE}.service`]);
  if (unit.code !== 0) return undefined;
  const line = (key: string) => unit.stdout.split("\n").find((l) => l.startsWith(`${key}=`))?.slice(key.length + 1);
  const named = /(?:^|\s)--config (?:"((?:\\.|[^"\\])*)"|(\S+))/.exec(line("ExecStart") ?? "");
  const config = (named?.[1]?.replace(/\\(.)/g, "$1") ?? named?.[2])?.replace(/%%/g, "%").replace(/\$\$/g, "$");
  const is = async (verb: string) => (await deps.exec(["systemctl", verb, "--quiet", `${HOST_SERVICE}.service`])).code === 0;
  // `systemctl cat` names each file it prints in a comment line above it.
  const { ours } = parseUnit(unit.stdout.replace(/^# \/.*\n/, ""));
  return { config: config ?? SYSTEM_HOST_CONFIG, ours, enabled: await is("is-enabled"), active: await is("is-active") };
}

interface HostView { path: string; file?: HostConfigFile; error?: string; service?: Service }

async function hostView(deps: Deps): Promise<HostView> {
  const service = await hostServiceState(deps);
  const path = service?.config ?? hostConfigPath(deps);
  try {
    const file = await readHostConfigFile(path);
    return { path, ...(file ? { file } : {}), ...(service ? { service } : {}) };
  } catch (e) {
    return { path, error: (e as Error).message, ...(service ? { service } : {}) };
  }
}

const pluginFiles = (view: HostView) => (view.file?.modules ?? []).map((m) => resolve(dirname(view.path), m));

async function hostConfigCheck(view: HostView, self: NodeInfo | undefined, deps: Deps): Promise<DeviceCheck> {
  const { path, file, error, service } = view;
  const validate = `hx host --check-config --config ${shQuote(path)}`;
  const issues: Issue[] = [];
  if (error) issues.push({ status: "fail", detail: error, fix: `edit ${shQuote(path)}, then: ${validate}` });
  if (file) {
    const repeated = file.plugins.find((name, i) => file.plugins.indexOf(name) !== i);
    if (repeated) issues.push({ status: "fail", detail: `plugin "${repeated}" is listed twice`, fix: `edit ${shQuote(path)}, then: ${validate}` });
    const unlisted = Object.keys(file.settings ?? {}).find((name) => !file.plugins.includes(name));
    if (unlisted) issues.push({ status: "fail", detail: `settings for "${unlisted}", which is not in "plugins"`, fix: `edit ${shQuote(path)}, then: ${validate}` });
    for (const file of pluginFiles(view)) {
      if (!(await stat(file).catch(() => undefined))?.isFile()) {
        issues.push({ status: "fail", detail: `local plugin file ${file} is missing or unreadable`, fix: `restore it or remove it from "modules" in ${shQuote(path)}` });
      }
    }
  }
  if (service && !(service.enabled && service.active)) {
    issues.push({ status: service.active ? "warn" : "fail", detail: `${HOST_SERVICE}.service is ${service.active ? "not enabled at boot" : "not running"}`,
      fix: service.active ? `sudo systemctl enable ${HOST_SERVICE}` : `sudo systemctl enable --now ${HOST_SERVICE} (why it stopped: journalctl -u ${HOST_SERVICE} -n 20)` });
  } else if (service && self && self.status !== "ok") {
    issues.push({ status: "warn", detail: `${HOST_SERVICE}.service is running but does not answer`, fix: `journalctl -u ${HOST_SERVICE} -n 20` });
  } else if (!service && file && self && self.status !== "ok") {
    issues.push({ status: "warn", detail: `${path} is set up but no hx host answers on this device`,
      fix: `hx host --config ${shQuote(path)} (at boot: sudo "$(command -v hx)" host install --config ${shQuote(path)})` });
  }
  const fine = file ? `${path}${service ? `, served by ${HOST_SERVICE}.service` : ""}`
    : !service ? "not set up: hx host is optional"
    : service.ours ? `no config file: ${HOST_SERVICE}.service serves the read-only plugins` : `no config file; ${HOST_SERVICE}.service was not written by hx host install`;
  return result("host config", fine, issues);
}

function pluginsCheck(view: HostView, self: NodeInfo | undefined, healthServed: boolean): DeviceCheck {
  const { path, file, service, error } = view;
  const issues: Issue[] = [];
  // Without a config, only a unit hx installed is known to serve the preset.
  const hosting = !!(file || service?.ours) && !error;
  const enabled = file?.plugins ?? readOnlyPreset();
  const restart = service ? `sudo systemctl restart ${HOST_SERVICE}` : `restart hx host --config ${shQuote(path)}`;
  if (hosting) {
    const served = self?.status === "ok" ? new Set(operationsOf(self).map((op) => op.module)) : undefined;
    const stale: string[] = [];
    for (const name of new Set(enabled)) {
      if (!isOfficialPlugin(name)) {
        issues.push({ status: "fail", detail: `unknown plugin "${name}"`, fix: `hx plugin disable ${name} --config ${shQuote(path)}` });
      } else if (officialPlugins[name].requiresSettings && file?.settings?.[name] === undefined) {
        issues.push({ status: "fail", detail: `plugin "${name}" has no settings`, fix: noDefaultsHint(name) });
      } else {
        try {
          const procedures = enablePlugins([], new Map(), [name], { settings: file?.settings ?? {} });
          if (procedures.some((p) => p.operatorOnly) && !file?.operator) {
            issues.push({ status: "fail", detail: `plugin "${name}" needs "operator" in the host config`, fix: `add "operator": {"user", "home"} to ${shQuote(path)}` });
          } else if (served && !served.has(name)) stale.push(name);
        } catch (e) {
          issues.push({ status: "fail", detail: (e as Error).message, fix: `hx plugin show ${name}, then edit ${shQuote(path)}` });
        }
      }
    }
    if (stale.length) issues.push({ status: "warn", detail: `enabled but not served by the running host: ${stale.join(", ")}`, fix: restart });
  }
  if (!healthServed) {
    issues.push({ status: "warn", detail: "no node serves health", fix: "on a node: hx plugin enable health, then restart hx host there" });
  }
  return result("plugins", hosting ? `${enabled.length} enabled: ${enabled.join(", ") || "none"}` : "none enabled on this device", issues);
}

async function updateCheck(deps: Deps): Promise<DeviceCheck> {
  let channel = "stable";
  let auto = false;
  const issues: Issue[] = [];
  try {
    ({ update: { channel, auto } } = await readClientConfig(deps));
  } catch (e) {
    issues.push({ status: "fail", detail: (e as Error).message, fix: `edit ${shQuote(configPath(deps))}` });
  }
  const blocker = selfUpdateBlocker(deps);
  if (blocker) return result("update channel", blocker, issues);
  try { channelBase(deps); }
  catch (e) { issues.push({ status: "warn", detail: (e as Error).message, fix: "set HX_UPDATE_URL, or install a signed hx release" }); }
  const { last, failed } = await readChannelState(deps);
  const byHand = failed?.reason === "rolled back by hand";
  if (failed && !byHand) {
    issues.push({ status: "warn", detail: `${failed.version} failed here (${failed.reason}); automatic updates skip it`, fix: "hx update --dry-run, then: hx update" });
  }
  if (last?.result.startsWith("refused:")) {
    issues.push({ status: "warn", detail: `last automatic update ${last.result}`, fix: "hx update --dry-run" });
  }
  return result("update channel", `${channel}, automatic updates ${auto ? "on" : "off"}${byHand ? `; skipping ${failed.version} (rolled back by hand)` : ""}`, issues);
}

/** Whether this account could create files in `dir`, or in the closest parent that exists. */
async function canCreateIn(dir: string): Promise<boolean> {
  try { await access(dir, constants.W_OK); return true; }
  catch (e) {
    const parent = dirname(dir);
    return (e as NodeJS.ErrnoException).code === "ENOENT" && parent !== dir ? canCreateIn(parent) : false;
  }
}

async function permissionsCheck(view: HostView, deps: Deps): Promise<DeviceCheck> {
  const issues: Issue[] = [];
  // Whoever can write these chooses what the host runs or where hx logs in and updates from.
  for (const path of [view.path, ...pluginFiles(view), configPath(deps)]) {
    const mode = (await stat(path).catch(() => undefined))?.mode;
    if (mode !== undefined && mode & 0o002) issues.push({ status: "fail", detail: `${path} is writable by every local user`, fix: `chmod o-w ${shQuote(path)}` });
  }
  const cache = cacheDir(deps);
  if (!await canCreateIn(cache)) {
    issues.push({ status: "warn", detail: `cannot write ${cache}`, fix: `sudo chown -R "$(id -un)" ${shQuote(cache)}` });
  }
  const auto = await readClientConfig(deps).then((c) => c.update.auto, () => false);
  if (auto && !selfUpdateBlocker(deps) && !await canCreateIn(dirname(deps.execPath))) {
    issues.push({ status: "warn", detail: `automatic updates are on but ${dirname(deps.execPath)} is not writable`, fix: "sudo hx update, or set update.auto to false" });
  }
  return result("permissions", "no problems found", issues);
}

/** Always the same five checks, in the order they depend on each other. */
export async function deviceChecks(input: DoctorInput, deps: Deps): Promise<DeviceCheck[]> {
  const self = input.nodes.find((n) => n.peer.self);
  // hx host is Linux only: elsewhere there is no config or plugin to fix on this device.
  const view = deps.platform === "linux" ? await hostView(deps) : { path: hostConfigPath(deps) };
  return [
    tailscaleCheck(input, deps),
    deps.platform === "linux" ? await hostConfigCheck(view, self, deps) : result("host config", "hx host runs on Linux only", []),
    pluginsCheck(view, self, input.healthServed || "error" in input.tailscale),
    await updateCheck(deps),
    await permissionsCheck(view, deps),
  ];
}
