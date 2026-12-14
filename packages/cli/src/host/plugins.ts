// Official plugins. Thin core rule: anything that touches the machine is a plugin; the core keeps discovery,
// dispatch, the host runtime and the identity gate. Every plugin is compiled into every build and disabled
// until named: the public host defaults to the read-only preset, the fleet host enables the plugins it lists
// with settings from site config (FLEET_PLUGINS in real.ts).
//
// Adding one:
//   1. Put the module under modules/<name>/ with its own real IO, exporting `<name>Module(deps)` and, when it
//      can run with defaults, a ready `procedures` export (so it also loads by file path). Settings change what a
//      procedure does, never its schema: a client checks a plugin against the schema embedded in its own build.
//   2. Add the name to OFFICIAL_PLUGINS (plugin-names.ts) and an entry below: `access` is the most it can do,
//      `procedures(settings)` builds it from host-supplied settings (site values, an operator) without IO.
//   3. Only `access: "read"` joins the read-only preset. "write" and "secret" plugins are explicit opt-in.
//      `requiresSettings` plugins have no defaults: a host config must give their settings, or the host refuses to start.
//   4. Start modules/<name>/CHANGELOG.md and point `changelog` at it. Leave `version` unset: the plugin ships in
//      lockstep with the core build version until it is released on its own.
import type { Procedure } from "@hx-exec/sdk";
import { diskModule } from "../../modules/disk/index.ts";
import { realDiskDeps, type RealDiskOptions } from "../../modules/disk/io.ts";
import { specsModule, specsSettings } from "../../modules/specs/index.ts";
import { realSpecsDeps } from "../../modules/specs/io.ts";
import { gpuModule, gpuSettings } from "../../modules/gpu/index.ts";
import { realGpuDeps } from "../../modules/gpu/io.ts";
import { healthModule, healthSettings, type HealthSettings } from "../../modules/health/index.ts";
import { realHealthDeps } from "../../modules/health/io.ts";
import { logsModule, type LogsSettings } from "../../modules/logs/index.ts";
import { realLogsDeps } from "../../modules/logs/io.ts";
import { powerModule, type PowerSettings } from "../../modules/power/index.ts";
import { realPowerDeps } from "../../modules/power/io.ts";
import { wakeModule } from "../../modules/wake/index.ts";
import { realWakeDeps } from "../../modules/wake/io.ts";
import { gapModule } from "../../modules/gap/index.ts";
import { realGapDeps, type RealGapOptions } from "../../modules/gap/io.ts";
import { secretsModule, secretsPlugin, type SecretsSettings } from "../../modules/secrets/index.ts";
import { realStoreIO } from "../../modules/secrets/io.ts";
import { svcModule, type SvcSettings } from "../../modules/svc/index.ts";
import { realSvcDeps } from "../../modules/svc/io.ts";
import { dockerModule, type DockerSettings } from "../../modules/docker/index.ts";
import { realDockerDeps } from "../../modules/docker/io.ts";
import { jobsModule, type JobsSettings } from "../../modules/jobs/index.ts";
import { realJobsDeps } from "../../modules/jobs/io.ts";
import { auditModule } from "../../modules/audit/index.ts";
import { realAuditDeps, type RealAuditOptions } from "../../modules/audit/io.ts";
import { enableHint, OFFICIAL_PLUGINS, type OfficialPluginName } from "../plugin-names.ts";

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
}

export interface OfficialPlugin<Settings = never> extends PluginInfo {
  /** The procedures on the real machine, all in the module of the plugin's name. No IO until a handler runs.
   * `settings` come from the host (fleet: site config); without them the plugin uses its own defaults. */
  procedures: (settings?: Settings) => Procedure[];
}

/** Settings each official plugin accepts from its host. */
export interface PluginSettings {
  disk: RealDiskOptions;
  /** Takes none; anything but {} is refused. */
  specs: unknown;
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
  /** Required, no defaults: repo, remote, branch, files (alias -> SOPS YAML path) and ageKeyFile; validated. */
  secrets: SecretsSettings;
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
}

export type OfficialCatalog = { readonly [N in OfficialPluginName]: OfficialPlugin<PluginSettings[N]> };
/** A catalog entry as config loading sees it: settings are whatever the host supplies for that name. */
export interface CatalogEntry extends PluginInfo {
  procedures(settings?: unknown): Procedure[];
}
/** Any catalog (tests substitute their own). */
export type PluginCatalog = Readonly<Record<string, CatalogEntry>>;

export const officialPlugins: OfficialCatalog = {
  disk: { summary: "Filesystems, pools and physical disks", access: "read", changelog: "apps/hx/cli/modules/disk/CHANGELOG.md",
    procedures: settings => diskModule(realDiskDeps(settings)) },
  specs: { summary: "Hardware inventory: system, CPU, memory, GPU, storage, network, PCI, USB, sensors", access: "read",
    changelog: "apps/hx/cli/modules/specs/CHANGELOG.md", procedures: settings => (specsSettings(settings), specsModule(realSpecsDeps())) },
  gpu: { summary: "GPU cards: model, driver, utilisation, memory, temperature, power and NVIDIA processes", access: "read",
    changelog: "apps/hx/cli/modules/gpu/CHANGELOG.md", procedures: settings => (gpuSettings(settings), gpuModule(realGpuDeps())) },
  health: { summary: "Lightweight health checks: load, memory, swap, filesystems, failed units, clock sync, reboot", access: "read",
    settings: {
      loadPerCpuWarn: "1-minute load average per CPU that warns (default 2)",
      memoryAvailableWarnPct: "available memory % below which it warns (default 10)",
      diskWarnPct: "filesystem use % that warns (default 90)",
      diskFailPct: "filesystem use % that fails (default 97)",
      ignoreUnits: "failed units to leave out, exact names (default none)" },
    changelog: "apps/hx/cli/modules/health/CHANGELOG.md", procedures: settings => healthModule(realHealthDeps(), healthSettings(settings)) },
  logs: { summary: "Systemd journal of allowed units: read and follow, credentials redacted (no unit allowed until configured)", access: "read",
    settings: {
      units: "units whose journal may be read; a bare name is a .service (default none: every read is refused)",
      redact: "extra regular expressions redacted after the built-in credential patterns" },
    changelog: "apps/hx/cli/modules/logs/CHANGELOG.md", procedures: settings => logsModule(realLogsDeps(), settings) },
  power: { summary: "Suspend, reboot or power off this machine: previewed, one-time token, audited (suspend only unless enabled)", access: "write",
    settings: {
      protected: "true refuses every action (default false)",
      actions: "allowed actions: suspend, reboot, poweroff (default suspend only)",
      delaySeconds: "seconds between apply and the action, 1 to 300 (default 3)" },
    changelog: "apps/hx/cli/modules/power/CHANGELOG.md", procedures: settings => powerModule(realPowerDeps(), settings) },
  wake: { summary: "Wake-on-LAN relay: magic packets to machines named in this host's config", access: "write",
    settings: {
      targets: "machines callers may wake: name -> {mac, broadcast?, port?} (default none)",
      packets: "magic packets per wake, 1 to 10 (default 3)" },
    changelog: "apps/hx/cli/modules/wake/CHANGELOG.md", procedures: settings => wakeModule(realWakeDeps(), settings) },
  gap: { summary: "Note missing hx features in a local store on this host", access: "write", changelog: "apps/hx/cli/modules/gap/CHANGELOG.md",
    procedures: settings => gapModule(realGapDeps(settings)) },
  secrets: { summary: "Write-only secrets in SOPS files in a Git repository: list names, check, set, rm; never returns values; audited",
    access: "secret",
    settings: {
      repo: "absolute path of the Git checkout holding the SOPS files (required)",
      remote: "Git remote to push to, such as origin (required)",
      branch: "branch to commit to, such as main (required)",
      files: "alias -> SOPS YAML path inside the repo, 1 to 32 (required)",
      ageKeyFile: "absolute path of the age identity that decrypts them (required)" }, requiresSettings: true, changelog: "apps/hx/cli/modules/secrets/CHANGELOG.md",
    procedures: settings => settings === undefined ? secretsModule() : secretsPlugin(settings, realStoreIO) },
  svc: { summary: "systemd services: list and status of any unit; start, stop or restart units in this host's allowlist", access: "write",
    settings: {
      units: "units start, stop and restart may change, exact names; a bare name is a .service (default none). Reads cover every unit" },
    changelog: "apps/hx/cli/modules/svc/CHANGELOG.md", procedures: settings => svcModule(realSvcDeps(), settings) },
  docker: { summary: "Docker containers: list, topology and redacted logs; start, stop or restart containers in this host's allowlist",
    access: "write",
    settings: {
      containers: "containers action may start, stop or restart, exact names (default none). Reads cover every container",
      socket: "Docker Engine socket, absolute path (default /var/run/docker.sock)",
      redact: "extra regular expressions redacted from log lines" }, changelog: "apps/hx/cli/modules/docker/CHANGELOG.md", procedures: settings => dockerModule(realDockerDeps(), settings) },
  jobs: { summary: "systemd timers: list and status of any timer; run an allowlisted timer's oneshot service now", access: "write",
    settings: {
      timers: "timers run may trigger, exact names; a bare name is a .timer (default none). Reads cover every timer" },
    changelog: "apps/hx/cli/modules/jobs/CHANGELOG.md", procedures: settings => jobsModule(realJobsDeps(), settings) },
  audit: { summary: "This host's audit log: secret calls and refusals, newest first; node owner only", access: "secret",
    changelog: "apps/hx/cli/modules/audit/CHANGELOG.md", procedures: settings => auditModule(realAuditDeps(settings)) },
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

/** What a fresh public host serves without a config: every read-only plugin. */
export const readOnlyPreset = (catalog: PluginCatalog = officialPlugins) =>
  OFFICIAL_PLUGINS.filter(name => catalog[name]?.access === "read");

/** `METHOD /path` of every plugin route that is not enabled -> how to enable it. */
export function disabledRoutes(enabled: readonly string[], catalog: PluginCatalog = officialPlugins): Map<string, string> {
  const routes = new Map<string, string>();
  for (const name of OFFICIAL_PLUGINS) {
    const plugin = catalog[name];
    if (!plugin || enabled.includes(name)) continue;
    for (const p of plugin.procedures()) routes.set(`${p.method} ${p.path}`, enableHint(name));
  }
  return routes;
}
