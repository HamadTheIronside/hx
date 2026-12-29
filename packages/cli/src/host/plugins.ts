// Official plugins. Thin core rule: anything that touches the machine is a plugin; the core keeps discovery,
// dispatch, the host runtime and the identity gate. Every plugin is compiled into every build and disabled
// until named: the public host defaults to the read-only preset, the fleet host enables the plugins it lists
// with settings from site config (FLEET_PLUGINS in real.ts).
//
// Adding one:
//   1. Put the plugin under plugins/<name>/ with its own real IO, exporting `<name>Plugin(deps)` and, when it
//      can run with defaults, a ready `procedures` export (so it also loads by file path). Settings change what a
//      procedure does, never its schema: a client checks a plugin against the schema embedded in its own build.
//   2. Add the name to OFFICIAL_PLUGINS (plugin-names.ts) and an entry below: `access` is the most it can do,
//      `procedures(settings)` builds it from host-supplied settings (site values, an operator) without IO.
//   3. Only `access: "read"` joins the read-only preset. "write" and "secret" plugins are explicit opt-in.
//      `requiresSettings` plugins have no defaults: a host config must give their settings, or the host refuses to start.
//   4. Start plugins/<name>/CHANGELOG.md and point `changelog` at it. Leave `version` unset: the plugin ships in
//      lockstep with the core build version until it is released on its own.
import type { Procedure } from "@hx-exec/sdk";
import { diskPlugin } from "../../plugins/disk/index.ts";
import { realDiskDeps, type RealDiskOptions } from "../../plugins/disk/io.ts";
import { specsPlugin, specsSettings, type SpecsSettings } from "../../plugins/specs/index.ts";
import { realSpecsDeps } from "../../plugins/specs/io.ts";
import { gpuPlugin, gpuSettings } from "../../plugins/gpu/index.ts";
import { realGpuDeps } from "../../plugins/gpu/io.ts";
import { healthPlugin, healthSettings, type HealthSettings } from "../../plugins/health/index.ts";
import { realHealthDeps } from "../../plugins/health/io.ts";
import { logsPlugin, type LogsSettings } from "../../plugins/logs/index.ts";
import { realLogsDeps } from "../../plugins/logs/io.ts";
import { powerPlugin, type PowerSettings } from "../../plugins/power/index.ts";
import { realPowerDeps } from "../../plugins/power/io.ts";
import { wakePlugin } from "../../plugins/wake/index.ts";
import { realWakeDeps } from "../../plugins/wake/io.ts";
import { gapPlugin } from "../../plugins/gap/index.ts";
import { realGapDeps, type RealGapOptions } from "../../plugins/gap/io.ts";
import { secretsPlugin, secretsProcedures, type SecretsSettings } from "../../plugins/secrets/index.ts";
import { realStoreIO } from "../../plugins/secrets/io.ts";
import { forwardStore } from "../../plugins/secrets/forward.ts";
import { type SecretsForward } from "../../plugins/secrets/index.ts";
import { realDeps } from "../deps.ts";
import type { Operator } from "./config-schema.ts";
import { operatorAccount } from "./operator-exec.ts";
import { svcPlugin, type SvcSettings } from "../../plugins/svc/index.ts";
import { realSvcDeps } from "../../plugins/svc/io.ts";
import { dockerPlugin, type DockerSettings } from "../../plugins/docker/index.ts";
import { realDockerDeps } from "../../plugins/docker/io.ts";
import { jobsPlugin, type JobsSettings } from "../../plugins/jobs/index.ts";
import { realJobsDeps } from "../../plugins/jobs/io.ts";
import { auditPlugin } from "../../plugins/audit/index.ts";
import { realAuditDeps, type RealAuditOptions } from "../../plugins/audit/io.ts";
import { inboxPlugin } from "../../plugins/inbox/index.ts";
import { execPlugin, type ExecSettings } from "../../plugins/exec/index.ts";
import { realExecDeps } from "../../plugins/exec/io.ts";
import { realInboxDeps } from "../../plugins/inbox/io.ts";
import { enableHint, OFFICIAL_PLUGINS, type OfficialPluginName } from "../plugin-names.ts";
import { specsDarwinPlugin } from "../../plugins/specs/darwin.ts";
import { realDarwinSpecsDeps } from "../../plugins/specs/darwin-io.ts";
import { gpuDarwinPlugin } from "../../plugins/gpu/darwin.ts";
import { realDarwinGpuDeps } from "../../plugins/gpu/darwin-io.ts";
import { healthDarwinPlugin } from "../../plugins/health/darwin.ts";
import { realDarwinHealthDeps } from "../../plugins/health/darwin-io.ts";
import { logsDarwinPlugin } from "../../plugins/logs/darwin.ts";
import { realDarwinLogsDeps } from "../../plugins/logs/darwin-io.ts";
import { powerDarwinPlugin } from "../../plugins/power/darwin.ts";
import { realDarwinPowerDeps } from "../../plugins/power/darwin-io.ts";
import { svcDarwinPlugin } from "../../plugins/svc/darwin.ts";
import { realDarwinSvcDeps } from "../../plugins/svc/darwin-io.ts";
import { jobsDarwinPlugin } from "../../plugins/jobs/darwin.ts";
import { realDarwinJobsDeps } from "../../plugins/jobs/darwin-io.ts";

const INVENTORY_SETTING = 'expected SATA ports by node, to report a port whose disk is missing: node -> {"ata1": {name, state}} (Linux; default none)';

/** Plugins that touch the machine pick their macOS backend here: same procedures, macOS tools behind them. */
const mac = () => process.platform === "darwin";

/** The most a plugin can do: read the machine, change it, or handle secrets. */
export type PluginAccess = "read" | "write" | "secret";

/** Fields every catalog entry has, whatever its settings. */
interface PluginInfo {
  summary: string;
  access: PluginAccess;
  /** Its own release version. Unset: lockstep with the core build version (`pluginVersion`). */
  version?: string;
  /** Repository path of the plugin's changelog: `## YYYY.MM.DD` headings, the date part of a build version. */
  changelog: string;
  /** No defaults: enabling it without settings is refused. Called without settings, `procedures` gives schemas only. */
  requiresSettings?: true;
  /** What a host owner may set under `settings.<name>` in the host config: key -> meaning and default.
   * `hx plugin show` prints it, so the CLI itself says what each plugin needs. */
  settings?: Readonly<Record<string, string>>;
  /** Set when the plugin needs Linux: what it reads or runs that other systems lack. Elsewhere it is never enabled. */
  linuxOnly?: string;
}

/** What the host itself lends a plugin, apart from its settings. */
export interface PluginHost {
  /** The host config's `operator`. */
  operator?: Operator;
}

export interface OfficialPlugin<Settings = never> extends PluginInfo {
  /** The procedures on the real machine, all under the plugin's name. No IO until a handler runs.
   * `settings` come from the host (fleet: site config); without them the plugin uses its own defaults. */
  procedures: (settings?: Settings, host?: PluginHost) => Procedure[];
}

/** Settings each official plugin accepts from its host. */
export interface PluginSettings {
  disk: RealDiskOptions;
  /** `inventory` as for disk (Linux); macOS takes none. */
  specs: SpecsSettings;
  /** Takes none; anything but {} is refused. */
  gpu: unknown;
  /** Thresholds (load per CPU, memory available, disk warn/fail) and failed units to ignore; validated. */
  health: HealthSettings;
  /** `units` allowed to be read (default none: every request refused) and extra `redact` patterns; validated. */
  logs: LogsSettings;
  /** `protected` refuses every action; `actions` (default suspend only) and `delaySeconds`; validated. */
  power: Partial<PowerSettings>;
  /** The relay config: `targets` by name ({mac, broadcast?, port?}) and `packets`; validated. Callers name a target only. */
  wake: unknown;
  gap: RealGapOptions;
  /** Required, no defaults: repo, remote, branch, files (alias -> SOPS YAML path) and ageKeyFile, or only forwardTo; validated. */
  secrets: SecretsSettings | SecretsForward;
  /** `units`: exact unit names svc.start/stop/restart may change (a bare name is a .service); default none. Reads are
   * unrestricted. Validated. */
  svc: SvcSettings;
  /** `containers`: exact names docker.action may start, stop or restart (default none); `socket` (default
   * /var/run/docker.sock); `redact` (extra log patterns). Reads are unrestricted. Validated. */
  docker: DockerSettings;
  /** `timers`: exact timer names jobs.run may trigger (a bare name is a .timer); default none. Reads are unrestricted.
   * Validated. */
  jobs: JobsSettings;
  /** `file`: the audit log to read; the public host supplies the file its own sink writes. */
  audit: RealAuditOptions;
  /** `store`: {type: "folder", path} (default the host's state directory) or {type: "webdav", url, username, passwordFile}; validated. */
  inbox: unknown;
  /** `maxSeconds`: the longest a command may run (default 3600); validated. */
  exec: Partial<ExecSettings>;
}

export type OfficialCatalog = { readonly [N in OfficialPluginName]: OfficialPlugin<PluginSettings[N]> };
/** A catalog entry as config loading sees it: settings are whatever the host supplies for that name. */
export interface CatalogEntry extends PluginInfo {
  procedures(settings?: unknown, host?: PluginHost): Procedure[];
}
/** Any catalog (tests substitute their own). */
export type PluginCatalog = Readonly<Record<string, CatalogEntry>>;

export const officialPlugins: OfficialCatalog = {
  disk: { summary: "Filesystems, pools and physical disks", access: "read", changelog: "apps/hx/cli/plugins/disk/CHANGELOG.md",
    settings: { inventory: INVENTORY_SETTING },
    procedures: settings => diskPlugin(realDiskDeps(settings)) },
  specs: { summary: "Hardware inventory: system, CPU, memory, GPU, storage, network, PCI, USB, sensors", access: "read",
    settings: { inventory: INVENTORY_SETTING },
    changelog: "apps/hx/cli/plugins/specs/CHANGELOG.md", procedures: settings => mac() ? specsDarwinPlugin(realDarwinSpecsDeps(), settings) : specsPlugin(realSpecsDeps(specsSettings(settings))) },
  gpu: { summary: "GPU cards: model, driver, utilization, memory, temperature, power and NVIDIA processes", access: "read",
    changelog: "apps/hx/cli/plugins/gpu/CHANGELOG.md", procedures: settings => mac() ? gpuDarwinPlugin(realDarwinGpuDeps(), settings) : (gpuSettings(settings), gpuPlugin(realGpuDeps())) },
  health: { summary: "Health checks: load, CPU temperature, memory, swap, filesystems, failed units (macOS: launchd agents), clock sync and reboot (Linux)", access: "read",
    settings: {
      loadPerCpuWarn: "1-minute load average per CPU that warns (default 2)",
      cpuTempWarnC: "CPU temperature in °C that warns (default 85)",
      cpuTempFailC: "CPU temperature in °C that fails (default 95)",
      memoryAvailableWarnPct: "available memory % below which it warns (default 10)",
      diskWarnPct: "filesystem use % that warns (default 90)",
      diskFailPct: "filesystem use % that fails (default 97)",
      ignoreUnits: "failed units to leave out, exact names (default none)" },
    changelog: "apps/hx/cli/plugins/health/CHANGELOG.md", procedures: settings => mac() ? healthDarwinPlugin(realDarwinHealthDeps(), healthSettings(settings)) : healthPlugin(realHealthDeps(), healthSettings(settings)) },
  logs: { summary: "Logs of allowed units (systemd journal; macOS unified log): read and follow, credentials redacted (no unit allowed until configured)", access: "read",
    settings: {
      units: "units whose journal may be read; a bare name is a .service (default none: every read is refused)",
      redact: "extra regular expressions redacted after the built-in credential patterns" },
    changelog: "apps/hx/cli/plugins/logs/CHANGELOG.md", procedures: settings => mac() ? logsDarwinPlugin(realDarwinLogsDeps(), settings) : logsPlugin(realLogsDeps(), settings) },
  power: { summary: "Suspend, reboot or power off this machine: previewed, one-time token, audited (suspend only unless enabled)", access: "write",
    settings: {
      protected: "true refuses every action (default false)",
      actions: "allowed actions: suspend, reboot, poweroff (default suspend only)",
      delaySeconds: "seconds between apply and the action, 1 to 300 (default 3)",
      checks: "extra idle checks: {name, command: [\"/program\", ...]} (idle when it exits 0) or {name, process: \"<regex>\"} (busy while a ps line matches); default none" },
    changelog: "apps/hx/cli/plugins/power/CHANGELOG.md", procedures: settings => mac() ? powerDarwinPlugin(realDarwinPowerDeps(), settings) : powerPlugin(realPowerDeps(), settings) },
  wake: { summary: "Wake-on-LAN relay: magic packets to machines named in this host's config", access: "write",
    settings: {
      targets: "machines callers may wake: name -> {mac, broadcast?, port?} (default none)",
      packets: "magic packets per wake, 1 to 10 (default 3)" },
    changelog: "apps/hx/cli/plugins/wake/CHANGELOG.md", procedures: settings => wakePlugin(realWakeDeps(), settings) },
  gap: { summary: "Note missing hx features in a local store on this host", access: "write", changelog: "apps/hx/cli/plugins/gap/CHANGELOG.md",
    procedures: settings => gapPlugin(realGapDeps(settings)) },
  secrets: { summary: "Write-only secrets in SOPS files in a Git repository: list names, check, set, rm; never returns values; audited",
    access: "secret",
    settings: {
      repo: "absolute path of the Git checkout holding the SOPS files (required)",
      remote: "Git remote to push to, such as origin (required)",
      branch: "branch to commit to, such as main (required)",
      files: "alias -> SOPS YAML path inside the repo, 1 to 32 (required)",
      ageKeyFile: "absolute path of the age identity that decrypts them (required)",
      forwardTo: "instead of all the above: the tailnet node that holds the store; this host checks and audits each call, then forwards it there" }, requiresSettings: true, changelog: "apps/hx/cli/plugins/secrets/CHANGELOG.md",
    procedures: (settings, host) => settings === undefined ? secretsProcedures() : secretsPlugin(settings,
      store => realStoreIO(store, process.env, () => operatorAccount(host?.operator)), Date.now,
      node => forwardStore(node, realDeps(new AbortController().signal))) },
  svc: { summary: "Services (systemd; macOS: launchd agents): list and status of any unit; start, stop or restart units in this host's allowlist", access: "write",
    settings: {
      units: "units start, stop and restart may change, exact names; a bare name is a .service (default none). Reads cover every unit" },
    changelog: "apps/hx/cli/plugins/svc/CHANGELOG.md", procedures: settings => mac() ? svcDarwinPlugin(realDarwinSvcDeps(), settings) : svcPlugin(realSvcDeps(), settings) },
  docker: { summary: "Docker containers: list, topology and redacted logs; start, stop or restart containers in this host's allowlist",
    access: "write",
    settings: {
      containers: "containers action may start, stop or restart, exact names (default none). Reads cover every container",
      socket: "Docker Engine socket, absolute path (default /var/run/docker.sock)",
      redact: "extra regular expressions redacted from log lines" }, changelog: "apps/hx/cli/plugins/docker/CHANGELOG.md", procedures: settings => dockerPlugin(realDockerDeps(), settings) },
  jobs: { summary: "Timers (systemd; macOS: scheduled launchd agents): list and status of any timer; run an allowlisted one now", access: "write",
    settings: {
      timers: "timers run may trigger, exact names; a bare name is a .timer (default none). Reads cover every timer" },
    changelog: "apps/hx/cli/plugins/jobs/CHANGELOG.md", procedures: settings => mac() ? jobsDarwinPlugin(realDarwinJobsDeps(), settings) : jobsPlugin(realJobsDeps(), settings) },
  audit: { summary: "This host's audit log: secret calls and refusals, newest first; node owner only", access: "secret",
    changelog: "apps/hx/cli/plugins/audit/CHANGELOG.md", procedures: settings => auditPlugin(realAuditDeps(settings)) },
  inbox: { summary: "A shared inbox for texts and files on this host, reachable from every device and by agents", access: "write",
    settings: {
      store: "where items are kept: {type: \"folder\", path: \"/absolute/folder\"} (default: hx/inbox in the host's state directory) " +
        "or {type: \"webdav\", url, username, passwordFile, allowHttp} for Nextcloud or another WebDAV server with ETags" },
    changelog: "apps/hx/cli/plugins/inbox/CHANGELOG.md", procedures: settings => inboxPlugin(realInboxDeps(settings)) },
  // Arbitrary commands as the host's account: owner only with a fresh whois (secret access), for nodes without Tailscale SSH.
  exec: { summary: "Run a command as this host's account for the node owner (hx run on nodes without Tailscale SSH); audited to syslog as hx-exec", access: "secret",
    settings: { maxSeconds: "the longest a command may run, in seconds, 1 to 86400 (default 3600)" },
    changelog: "apps/hx/cli/plugins/exec/CHANGELOG.md", procedures: settings => execPlugin(realExecDeps(), settings) },
};

/** Every plugin's procedures with default settings: the schemas clients embed to recognise official plugins. */
export const allPluginProcedures = (catalog: PluginCatalog = officialPlugins) =>
  pluginNames(catalog).flatMap(name => catalog[name]!.procedures());

/** A plugin's version on a build whose core version is `core`. */
export const pluginVersion = (plugin: Pick<PluginInfo, "version">, core: string) => plugin.version ?? core;

/** What a host advertises about its catalog in /.well-known/hx. */
export interface PluginStatus { name: string; version: string; access: PluginAccess; enabled: boolean }

/** Every plugin compiled into this build, its version and whether this host serves it. */
export function catalogStatus(enabled: readonly string[], core: string, catalog: PluginCatalog = officialPlugins): PluginStatus[] {
  return pluginNames(catalog).map(name => {
    const plugin = catalog[name]!;
    return { name, version: pluginVersion(plugin, core), access: plugin.access, enabled: enabled.includes(name) };
  });
}

export const pluginNames = (catalog: PluginCatalog = officialPlugins) => Object.keys(catalog).sort();

/** Where `hx host` runs (process.platform values). */
export const HOST_PLATFORMS: readonly string[] = ["linux", "darwin"];

/** Why `name` cannot run on `platform` (a process.platform value); undefined when it can. */
export function unsupportedOn(name: string, platform: string, catalog: PluginCatalog = officialPlugins): string | undefined {
  const reason = Object.hasOwn(catalog, name) ? catalog[name]!.linuxOnly : undefined;
  return reason && platform !== "linux" ? `plugin "${name}" runs on Linux only (${reason})` : undefined;
}

/** What a fresh public host serves without a config: every read-only plugin this platform can run. */
export const readOnlyPreset = (catalog: PluginCatalog = officialPlugins, platform: string = process.platform) =>
  OFFICIAL_PLUGINS.filter(name => catalog[name]?.access === "read" && !unsupportedOn(name, platform, catalog));

/** `METHOD /path` of every plugin route that is not enabled -> how to enable it, or why this platform cannot. */
export function disabledRoutes(enabled: readonly string[], catalog: PluginCatalog = officialPlugins, platform: string = process.platform): Map<string, string> {
  const routes = new Map<string, string>();
  for (const name of OFFICIAL_PLUGINS) {
    const plugin = catalog[name];
    if (!plugin || enabled.includes(name)) continue;
    const hint = unsupportedOn(name, platform, catalog) ?? enableHint(name);
    for (const p of plugin.procedures()) routes.set(`${p.method} ${p.path}`, hint);
  }
  return routes;
}
