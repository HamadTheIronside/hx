// Plugin `health` on macOS: the same procedure and checks over sysctl, the mount table and the user's launchd jobs.
// No unprivileged CPU sensor, NTP sync state or pending-reboot flag exists, so `cpu-temp` says so and `clock` and
// `reboot` are left out; `launchd` stands in for failed systemd units.
import type { DiskDeps } from "../disk/index.ts";
import { duration, failedCheck, filesystemsCheck, healthProcedures, healthSettings, loadCheck, round, runHealthProbes, SWAP_WARN_PCT,
  type HealthProbe, type HealthSettings, type HealthView } from "./index.ts";

export interface HealthDarwinDeps {
  now: () => number;
  /** The 1-minute load average. */
  loadavg: () => number;
  cpuCount: () => number;
  /** A command's stdout; throws when it fails. */
  run: (argv: string[]) => Promise<string>;
  /** Names in a directory; empty when there is no such directory. */
  list: (path: string) => Promise<string[]>;
  /** The user's home directory. */
  home: () => string;
  disk: DiskDeps;
  /** Resolves "timeout" after `ms`. */
  timeout: (ms: number) => Promise<"timeout">;
}

/** `sysctl -n vm.swapusage`: `total = 2048.00M  used = 1024.50M  free = 1023.50M  (encrypted)`, as MiB. */
export function parseSwapUsage(text: string): { totalMb: number; usedMb: number } {
  const field = (name: string) => {
    const m = new RegExp(`\\b${name} = (\\d+(?:\\.\\d+)?)([KMGT])\\b`).exec(text);
    if (!m) throw new Error(`no ${name} in vm.swapusage`);
    return Number(m[1]) * { K: 1 / 1024, M: 1, G: 1024, T: 1024 * 1024 }[m[2] as "K" | "M" | "G" | "T"];
  };
  return { totalMb: field("total"), usedMb: field("used") };
}

/** `sysctl -n kern.boottime`: `{ sec = 1765790000, usec = 123456 } Mon Dec 15 10:00:00 2026`, as epoch ms. */
export function parseBootTime(text: string): number {
  const m = /\{\s*sec = (\d+), usec = (\d+)\s*\}/.exec(text);
  if (!m) throw new Error("unreadable kern.boottime");
  return Number(m[1]) * 1000 + Math.floor(Number(m[2]) / 1000);
}

/** `launchctl list`: `PID<TAB>Status<TAB>Label` rows; a stopped job has PID `-`. */
export function parseLaunchctlList(text: string): Map<string, { running: boolean; status: number }> {
  const jobs = new Map<string, { running: boolean; status: number }>();
  const lines = text.split("\n");
  if (!/^PID\s+Status\s+Label\s*$/.test(lines[0] ?? "")) throw new Error("unrecognized launchctl list output");
  for (const line of lines.slice(1)) {
    const m = /^(-|\d+)\t(-?\d+)\t(\S.*)$/.exec(line);
    if (m) jobs.set(m[3]!, { running: m[1] !== "-", status: Number(m[2]) });
  }
  return jobs;
}

/** A launchd property list (as `plutil -convert json` JSON) whose job launchd keeps alive; its label, else undefined. */
export function keepAliveLabel(json: string): string | undefined {
  const plist: unknown = JSON.parse(json);
  if (!plist || typeof plist !== "object") return undefined;
  const { Label: label, KeepAlive: keepAlive } = plist as Record<string, unknown>;
  const kept = keepAlive === true || (!!keepAlive && typeof keepAlive === "object" && !Array.isArray(keepAlive));
  return kept && typeof label === "string" ? label : undefined;
}

const SYSCTL = "/usr/sbin/sysctl";

const probes: [string, HealthProbe<HealthDarwinDeps>][] = [
  ["load", async (deps, s) => loadCheck(round(deps.loadavg(), 2), deps.cpuCount(), s)],
  // Apple silicon sensors need powermetrics (root) or private SMC interfaces.
  ["cpu-temp", async () => ({ status: "unknown", detail: "no CPU temperature sensor" })],
  ["memory", async (deps, s) => {
    const text = (await deps.run([SYSCTL, "-n", "kern.memorystatus_level"])).trim();
    const pct = /^\d+$/.test(text) ? Number(text) : Number.NaN;
    if (!(pct >= 0 && pct <= 100)) throw new Error("unreadable kern.memorystatus_level");
    return { status: pct < s.memoryAvailableWarnPct ? "warn" : "ok", value: pct,
      detail: `${pct}% kern.memorystatus_level (warn below ${s.memoryAvailableWarnPct}%)` };
  }],
  // macOS adds swap files as it needs them, so a high share of the current total is routine, not a warning.
  ["swap", async (deps) => {
    const { totalMb, usedMb } = parseSwapUsage(await deps.run([SYSCTL, "-n", "vm.swapusage"]));
    if (totalMb === 0) return { status: "ok", value: 0, detail: "no swap in use" };
    const pct = round(100 * usedMb / totalMb);
    return { status: "ok", value: pct,
      detail: `${pct}% of swap used (${Math.round(usedMb)} of ${Math.round(totalMb)} MiB; macOS grows swap on demand, so it does not warn at ${SWAP_WARN_PCT}%)` };
  }],
  ["filesystems", (deps, s) => filesystemsCheck(deps.disk, s)],
  // The user's own agents launchd keeps alive: one stopped after a nonzero exit is crash-looping or throttled.
  ["launchd", async (deps, s) => {
    const dir = `${deps.home()}/Library/LaunchAgents`;
    const files = (await deps.list(dir)).filter((name) => name.endsWith(".plist")).sort();
    let unreadable = 0;
    const labels = (await Promise.all(files.map((name) => deps.run(["/usr/bin/plutil", "-convert", "json", "-o", "-", `${dir}/${name}`])
      .then(keepAliveLabel).catch(() => { unreadable++; return undefined; })))).filter((label) => label !== undefined);
    const jobs = parseLaunchctlList(await deps.run(["/bin/launchctl", "list"]));
    const failed = labels.filter((label) => { const job = jobs.get(label); return !!job && !job.running && job.status !== 0; });
    const result = failedCheck(failed, s, "job", (label) => `${label} (exit ${jobs.get(label)!.status})`);
    const missing = labels.filter(label => !jobs.has(label)).length;
    if (!missing && !unreadable) return result;
    return { ...result, status: result.status === "fail" ? "fail" : "unknown",
      detail: `${result.detail} among ${labels.length - missing} inspected KeepAlive jobs, ${missing} missing, ${unreadable} unreadable` };
  }],
  ["uptime", async (deps) => {
    const seconds = (deps.now() - parseBootTime(await deps.run([SYSCTL, "-n", "kern.boottime"]))) / 1000;
    if (!Number.isFinite(seconds) || seconds < 0) throw new Error("boot time is in the future");
    return { status: "ok", value: Math.floor(seconds), detail: `up ${duration(seconds)}` };
  }],
];

export const healthDarwinCheck = (deps: HealthDarwinDeps, settings?: HealthSettings): Promise<HealthView> => runHealthProbes(probes, deps, settings);

export const healthDarwinPlugin = (deps: HealthDarwinDeps, settings?: HealthSettings) => {
  const s = healthSettings(settings);
  return healthProcedures(() => healthDarwinCheck(deps, s));
};
