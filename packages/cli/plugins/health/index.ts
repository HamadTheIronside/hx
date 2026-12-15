// Plugin `health`: the lightweight machine health check. Generic Linux signals (load, CPU temperature, memory, swap,
// filesystems, failed systemd units, clock sync, uptime, pending reboot), each bounded and independent: a reader that fails
// or hangs makes its own check "unknown", never the whole answer.
import { defineModule } from "@hx-exec/sdk";
import { diskUsage, type DiskDeps } from "../disk/index.ts";
import { cpuTemperature } from "./cpu-temp.ts";
import { realHealthDeps } from "./io.ts";

export type CheckStatus = "ok" | "warn" | "fail" | "unknown";
export type OverallStatus = "ok" | "warn" | "fail";

export interface HealthCheck {
  check: string;
  status: CheckStatus;
  detail: string;
  value?: number;
}

export interface HealthView {
  status: OverallStatus;
  checkedAt: number;
  checks: HealthCheck[];
}

export interface HealthDeps {
  now: () => number;
  /** A whole file; throws when it cannot be read. */
  read: (path: string) => Promise<string>;
  exists: (path: string) => Promise<boolean>;
  /** Names in a directory; empty when there is no such directory. */
  list: (path: string) => Promise<string[]>;
  cpuCount: () => number;
  /** A command's stdout; undefined when the program is not installed; throws when it fails. */
  run: (argv: string[]) => Promise<string | undefined>;
  disk: DiskDeps;
  /** Resolves "timeout" after `ms`. */
  timeout: (ms: number) => Promise<"timeout">;
}

export interface HealthSettings {
  /** 1-minute load average per CPU at or above which `load` warns. Default 2. */
  loadPerCpuWarn?: number;
  /** CPU temperature (°C) at or above which `cpu-temp` warns. Default 85. */
  cpuTempWarnC?: number;
  /** CPU temperature (°C) at or above which `cpu-temp` fails. Default 95. */
  cpuTempFailC?: number;
  /** MemAvailable share of MemTotal (%) below which `memory` warns. Default 10. */
  memoryAvailableWarnPct?: number;
  /** Filesystem use (%) at or above which `filesystems` warns. Default 90. */
  diskWarnPct?: number;
  /** Filesystem use (%) at or above which `filesystems` fails. Default 97. */
  diskFailPct?: number;
  /** Exact unit names (`foo.service`) whose failure is expected. */
  ignoreUnits?: string[];
}

export const HEALTH_DEFAULTS = { loadPerCpuWarn: 2, cpuTempWarnC: 85, cpuTempFailC: 95, memoryAvailableWarnPct: 10, diskWarnPct: 90, diskFailPct: 97 } as const;
/** Swap use (%) at or above which `swap` warns. */
export const SWAP_WARN_PCT = 80;
/** Deadline of each check. */
export const CHECK_TIMEOUT_MS = 5000;
const REBOOT_FLAGS = ["/run/reboot-required", "/var/run/reboot-required"];

/** Validated settings with defaults filled in; throws a clear Error on unknown keys or bad types and ranges. */
export function healthSettings(value: unknown): Required<HealthSettings> {
  if (value === undefined) return { ...HEALTH_DEFAULTS, ignoreUnits: [] };
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("health settings must be an object");
  const input = value as Record<string, unknown>;
  const known = ["loadPerCpuWarn", "cpuTempWarnC", "cpuTempFailC", "memoryAvailableWarnPct", "diskWarnPct", "diskFailPct", "ignoreUnits"];
  const unknown = Object.keys(input).filter((key) => !known.includes(key));
  if (unknown.length) throw new Error(`health settings: unknown key ${unknown.join(", ")} (known: ${known.join(", ")})`);
  const num = (key: keyof typeof HEALTH_DEFAULTS, min: number, max: number, minExclusive = false): number => {
    const v = input[key];
    if (v === undefined) return HEALTH_DEFAULTS[key];
    if (typeof v !== "number" || !Number.isFinite(v) || (minExclusive ? v <= min : v < min) || v > max)
      throw new Error(`health settings: ${key} must be a number ${minExclusive ? ">" : ">="} ${min} and <= ${max}`);
    return v;
  };
  const settings = {
    loadPerCpuWarn: num("loadPerCpuWarn", 0, 1000, true),
    cpuTempWarnC: num("cpuTempWarnC", 0, 150, true),
    cpuTempFailC: num("cpuTempFailC", 0, 150, true),
    memoryAvailableWarnPct: num("memoryAvailableWarnPct", 0, 100),
    diskWarnPct: num("diskWarnPct", 0, 100),
    diskFailPct: num("diskFailPct", 0, 100),
    ignoreUnits: [] as string[],
  };
  if (settings.cpuTempWarnC > settings.cpuTempFailC) throw new Error("health settings: cpuTempWarnC must be <= cpuTempFailC");
  if (settings.diskWarnPct > settings.diskFailPct) throw new Error("health settings: diskWarnPct must be <= diskFailPct");
  const units = input.ignoreUnits;
  if (units !== undefined) {
    if (!Array.isArray(units)) throw new Error("health settings: ignoreUnits must be an array of unit names");
    for (const unit of units)
      if (typeof unit !== "string" || !/^[^\s*?[\]]+$/.test(unit))
        throw new Error(`health settings: ignoreUnits entries must be exact unit names without spaces or globs, got ${JSON.stringify(unit)}`);
    settings.ignoreUnits = [...units];
  }
  return settings;
}

export const round = (n: number, digits = 1) => Math.round(n * 10 ** digits) / 10 ** digits;
const firstLine = (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n", 1)[0]!.slice(0, 200);

/** The leading decimal of a /proc file; NaN when there is none. */
const firstNumber = (text: string) => Number(/^\s*(\d+(?:\.\d+)?)(?:\s|$)/.exec(text)?.[1] ?? Number.NaN);

/** /proc/meminfo as kB values by key. */
function parseMeminfo(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of text.split("\n")) {
    const m = /^(\w+(?:\(\w+\))?):\s+(\d+)/.exec(line);
    if (m) out.set(m[1]!, Number(m[2]));
  }
  return out;
}

export function duration(seconds: number): string {
  const d = Math.floor(seconds / 86400), h = Math.floor(seconds % 86400 / 3600), m = Math.floor(seconds % 3600 / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

export type Check = Omit<HealthCheck, "check">;
/** One named check over some machine `D`; throwing makes it "unknown". */
export type HealthProbe<D> = (deps: D, s: Required<HealthSettings>) => Promise<Check>;
type Probe = HealthProbe<HealthDeps>;

/** The `load` check from a 1-minute load average and a CPU count. */
export function loadCheck(load: number, cpus: number, s: Required<HealthSettings>): Check {
  if (!Number.isFinite(load) || !(cpus > 0)) throw new Error("unreadable load average or CPU count");
  const perCpu = round(load / cpus, 2);
  return { status: perCpu >= s.loadPerCpuWarn ? "warn" : "ok", value: perCpu,
    detail: `1-min load ${load} on ${cpus} CPU${cpus === 1 ? "" : "s"} (${perCpu} per CPU, warn at ${s.loadPerCpuWarn})` };
}

/** The `filesystems` check over the disk plugin's usage. */
export async function filesystemsCheck(disk: DiskDeps, s: Required<HealthSettings>): Promise<Check> {
  const rows = await diskUsage(disk);
  if (!rows.length) return { status: "ok", detail: "no storage filesystems found" };
  const max = Math.max(...rows.map((r) => r.usePct));
  const full = rows.filter((r) => r.usePct >= s.diskWarnPct).sort((a, b) => b.usePct - a.usePct);
  if (!full.length) return { status: "ok", value: max,
    detail: `${rows.length} filesystem${rows.length === 1 ? "" : "s"} below ${s.diskWarnPct}% (fullest ${max}%)` };
  return { status: max >= s.diskFailPct ? "fail" : "warn", value: max,
    detail: `${full.map((r) => `${r.mount} ${r.usePct}%`).join(", ")} (warn at ${s.diskWarnPct}%, fail at ${s.diskFailPct}%)` };
}

/** Failed unit or job names, minus the ignored ones, as one check. */
export function failedCheck(failed: string[], s: Required<HealthSettings>, noun: string, describe = (name: string) => name): Check {
  const relevant = failed.filter((unit) => !s.ignoreUnits.includes(unit));
  const ignored = failed.length - relevant.length;
  const note = ignored ? ` (${ignored} ignored)` : "";
  return relevant.length
    ? { status: "fail", value: relevant.length, detail: `failed ${noun}${relevant.length === 1 ? "" : "s"}: ${relevant.map(describe).join(", ")}${note}` }
    : { status: "ok", value: 0, detail: `no failed ${noun}s${note}` };
}

const probes: [string, Probe][] = [
  ["load", async (deps, s) => loadCheck(firstNumber(await deps.read("/proc/loadavg")), deps.cpuCount(), s)],
  ["cpu-temp", async (deps, s) => {
    const found = await cpuTemperature({ list: deps.list, read: (path) => deps.read(path).catch(() => undefined) });
    if (!found) return { status: "unknown", detail: "no CPU temperature sensor" };
    if (found.tempC === undefined) throw new Error(`unreadable CPU sensor ${found.sensor}`);
    const value = round(found.tempC);
    return { status: value >= s.cpuTempFailC ? "fail" : value >= s.cpuTempWarnC ? "warn" : "ok", value,
      detail: `${value} °C (${found.sensor}; warn at ${s.cpuTempWarnC} °C, fail at ${s.cpuTempFailC} °C)` };
  }],
  ["memory", async (deps, s) => {
    const info = parseMeminfo(await deps.read("/proc/meminfo"));
    const total = info.get("MemTotal"), available = info.get("MemAvailable");
    if (!total || available === undefined) throw new Error("MemTotal or MemAvailable missing from /proc/meminfo");
    const pct = round(100 * available / total);
    return { status: pct < s.memoryAvailableWarnPct ? "warn" : "ok", value: pct,
      detail: `${pct}% of memory available (warn below ${s.memoryAvailableWarnPct}%)` };
  }],
  ["swap", async (deps) => {
    const info = parseMeminfo(await deps.read("/proc/meminfo"));
    const total = info.get("SwapTotal"), free = info.get("SwapFree");
    if (total === undefined || free === undefined) throw new Error("SwapTotal or SwapFree missing from /proc/meminfo");
    if (total === 0) return { status: "ok", value: 0, detail: "no swap configured" };
    const pct = round(100 * (total - free) / total);
    return { status: pct >= SWAP_WARN_PCT ? "warn" : "ok", value: pct, detail: `${pct}% of swap used (warn at ${SWAP_WARN_PCT}%)` };
  }],
  ["filesystems", (deps, s) => filesystemsCheck(deps.disk, s)],
  ["systemd", async (deps, s) => {
    const out = await deps.run(["systemctl", "--failed", "--no-legend", "--plain"]);
    if (out === undefined) return { status: "unknown", detail: "systemd not available" };
    return failedCheck(out.split("\n").map((line) => line.trim().split(/\s+/, 1)[0]!).filter(Boolean), s, "unit");
  }],
  ["clock", async (deps) => {
    const out = await deps.run(["timedatectl", "show", "-p", "NTPSynchronized", "--value"]);
    if (out === undefined) return { status: "unknown", detail: "timedatectl not available" };
    const value = out.trim();
    if (value === "yes") return { status: "ok", detail: "clock synchronized" };
    if (value === "no") return { status: "warn", detail: "clock not synchronized" };
    throw new Error(`unexpected NTPSynchronized value ${JSON.stringify(value.slice(0, 40))}`);
  }],
  ["uptime", async (deps) => {
    const seconds = firstNumber(await deps.read("/proc/uptime"));
    if (!Number.isFinite(seconds) || seconds < 0) throw new Error("unreadable /proc/uptime");
    return { status: "ok", value: Math.floor(seconds), detail: `up ${duration(seconds)}` };
  }],
  ["reboot", async (deps) => {
    const flagged = (await Promise.all(REBOOT_FLAGS.map((path) => deps.exists(path)))).some(Boolean);
    return flagged ? { status: "warn", detail: "reboot required" } : { status: "ok", detail: "no reboot required" };
  }],
];

type Clocked = Pick<HealthDeps, "now" | "timeout">;

async function runProbe<D extends Clocked>(name: string, probe: HealthProbe<D>, deps: D, settings: Required<HealthSettings>): Promise<HealthCheck> {
  try {
    const result = await Promise.race([probe(deps, settings), deps.timeout(CHECK_TIMEOUT_MS)]);
    if (result === "timeout") return { check: name, status: "unknown", detail: `timed out after ${CHECK_TIMEOUT_MS / 1000}s` };
    return { check: name, ...result };
  } catch (error) {
    return { check: name, status: "unknown", detail: `could not check: ${firstLine(error)}` };
  }
}

const RANK: Record<CheckStatus, number> = { ok: 0, unknown: 1, warn: 1, fail: 2 };
/** The worst check; "unknown" counts as warn. */
export function rollup(checks: Pick<HealthCheck, "status">[]): OverallStatus {
  const worst = Math.max(0, ...checks.map((c) => RANK[c.status]));
  return worst === 2 ? "fail" : worst === 1 ? "warn" : "ok";
}

/** Every probe at once, each bounded by its own deadline. */
export async function runHealthProbes<D extends Clocked>(list: [string, HealthProbe<D>][], deps: D, settings?: HealthSettings): Promise<HealthView> {
  const s = healthSettings(settings);
  const checkedAt = deps.now();
  const checks = await Promise.all(list.map(([name, probe]) => runProbe(name, probe, deps, s)));
  return { status: rollup(checks), checkedAt, checks };
}

export const healthCheck = (deps: HealthDeps, settings?: HealthSettings): Promise<HealthView> => runHealthProbes(probes, deps, settings);

const statuses = (values: string[]) => ({ type: "string", enum: values } as const);
export const healthResponse = {
  type: "object",
  required: ["status", "checkedAt", "checks"],
  properties: {
    status: statuses(["ok", "warn", "fail"]),
    checkedAt: { type: "number", "x-hx-format": "epoch-ms" },
    checks: {
      type: "array",
      items: {
        type: "object",
        required: ["check", "status", "detail"],
        properties: { check: { type: "string" }, status: statuses(["ok", "warn", "fail", "unknown"]), detail: { type: "string" }, value: { type: "number" } },
      },
    },
  },
} as const;

/** The plugin's procedures around one platform's check; every platform serves this exact schema. */
export const healthProcedures = (check: () => Promise<HealthView>) => defineModule("health", [
    {
      action: "check",
      summary: "Health checks of this machine",
      method: "GET",
      path: "/health/check",
      hx: { readOnly: true, scope: "read" },
      response: healthResponse,
      handler: check,
    },
  ]);

export const healthPlugin = (deps: HealthDeps, settings?: HealthSettings) => {
  const s = healthSettings(settings);
  return healthProcedures(() => healthCheck(deps, s));
};

/** Loading this file by path (`{"modules": [".../health/index.ts"]}`) serves the plugin on the real machine. */
export const procedures = healthPlugin(realHealthDeps());
