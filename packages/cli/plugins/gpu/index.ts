// Plugin `gpu` (official plugin): GPU inventory and live telemetry of this machine, from sysfs and nvidia-smi.
// Generic and site-free; `gpu.devices` (`GET /gpu`) never collides with a host's own gpu routes such as /gpu/status.
import { defineModule, type Schema } from "@hx-exec/sdk";
import { realGpuDeps } from "./io.ts";

/** The machine, injected so tests are pure. Every function answers "not there" instead of throwing, except `run`. */
export interface GpuDeps {
  /** The tool is on PATH. */
  available: (tool: string) => boolean;
  /** stdout lines of a bounded command; throws when it fails or times out. */
  run: (argv: string[]) => Promise<string[]>;
  /** File contents, or undefined when missing or unreadable. */
  read: (path: string) => Promise<string | undefined>;
  /** Directory entries, or undefined when missing or unreadable. */
  list: (dir: string) => Promise<string[] | undefined>;
  /** Real path of a link, or undefined when it does not resolve. */
  resolve: (path: string) => Promise<string | undefined>;
}

export type GpuVendor = "nvidia" | "amd" | "intel" | "other";

export interface GpuProcess {
  pid: number;
  name: string;
  memoryUsedBytes?: number;
}

export interface GpuCard {
  /** Position in this list (PCI bus order). */
  index: number;
  vendor: GpuVendor;
  /** PCI vendor and device ids, lower-case hex without 0x. */
  vendorId?: string;
  deviceId?: string;
  model: string;
  pciBusId: string;
  driver?: string;
  driverVersion?: string;
  /** Kernel runtime power state; telemetry is not read from a suspended card, so the answer never wakes it. */
  runtimeStatus?: string;
  utilizationPct?: number;
  memoryUsedBytes?: number;
  memoryTotalBytes?: number;
  temperatureC?: number;
  powerW?: number;
  powerLimitW?: number;
  fanPct?: number;
  processes: GpuProcess[];
}

export interface GpuView {
  cards: GpuCard[];
  warnings: string[];
}

/** The gpu plugin takes no host settings. */
export function gpuSettings(value: unknown): undefined {
  if (value === undefined || (typeof value === "object" && value !== null && !Array.isArray(value) && !Object.keys(value).length)) return undefined;
  throw new Error("gpu takes no settings");
}

const DRM = "/sys/class/drm";
const PCI = "/sys/bus/pci/devices";
const VENDORS: Record<string, GpuVendor> = { "10de": "nvidia", "1002": "amd", "8086": "intel" };
/** Firmware framebuffers expose a DRM card but are not GPUs. */
const FRAMEBUFFERS = new Set(["simpledrm", "ofdrm", "efifb", "vesafb", "simple-framebuffer"]);
const MIB = 1024 * 1024;

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const hex = (s: string | undefined) => s?.trim().toLowerCase().replace(/^0x/, "") || undefined;
/** A plain number from sysfs or nvidia-smi; "[N/A]", "[Not Supported]" and junk are absent. */
export function num(s: string | undefined): number | undefined {
  const t = s?.trim();
  return t && /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : undefined;
}
const scale = (n: number | undefined, by: number) => n === undefined ? undefined : n * by;
const round = (n: number | undefined) => n === undefined ? undefined : Math.round(n * 10) / 10;

/** nvidia-smi prints an 8-digit PCI domain ("00000000:01:00.0"); sysfs uses 4 ("0000:01:00.0"). */
export function normalizeBusId(id: string): string {
  const m = /^([0-9a-f]+):([0-9a-f]{2}):([0-9a-f]{2})\.([0-7])$/i.exec(id.trim());
  return m ? `${parseInt(m[1]!, 16).toString(16).padStart(4, "0")}:${m[2]}:${m[3]}.${m[4]}`.toLowerCase() : id.trim().toLowerCase();
}

/** Real device directories of display devices: every DRM card plus every PCI display-class device. */
async function sysfsDevices(deps: GpuDeps, warnings: string[]): Promise<string[]> {
  const [drm, pci] = await Promise.all([deps.list(DRM), deps.list(PCI)]);
  if (!drm) warnings.push(`Could not list ${DRM}; only PCI display devices are shown.`);
  const fromDrm = await Promise.all((drm ?? []).filter(n => /^card\d+$/.test(n)).map(n => deps.resolve(`${DRM}/${n}/device`)));
  const fromPci = await Promise.all((pci ?? []).map(async n =>
    (await deps.read(`${PCI}/${n}/class`))?.trim().startsWith("0x03") ? (await deps.resolve(`${PCI}/${n}`)) ?? `${PCI}/${n}` : undefined));
  return [...new Set([...fromDrm, ...fromPci].filter((p): p is string => !!p))];
}

async function hwmon(deps: GpuDeps, dev: string): Promise<Partial<GpuCard>> {
  const dir = ((await deps.list(`${dev}/hwmon`)) ?? []).filter(n => /^hwmon\d+$/.test(n)).sort()[0];
  if (!dir) return {};
  const at = (file: string) => deps.read(`${dev}/hwmon/${dir}/${file}`).then(num);
  const [temp, average, input, cap, pwm, pwmMax] = await Promise.all(
    ["temp1_input", "power1_average", "power1_input", "power1_cap", "pwm1", "pwm1_max"].map(at));
  return {
    temperatureC: scale(temp, 1 / 1000),
    powerW: round(scale(average ?? input, 1 / 1e6)),
    powerLimitW: round(scale(cap, 1 / 1e6)),
    fanPct: pwm === undefined ? undefined : Math.round((pwm * 100) / (pwmMax || 255)),
  };
}

/** One display device from sysfs; undefined for a firmware framebuffer. */
async function readCard(deps: GpuDeps, dev: string): Promise<Omit<GpuCard, "index"> | undefined> {
  const [vendorId, deviceId, driverPath, runtime, product] = await Promise.all([
    deps.read(`${dev}/vendor`).then(hex), deps.read(`${dev}/device`).then(hex), deps.resolve(`${dev}/driver`),
    deps.read(`${dev}/power/runtime_status`), deps.read(`${dev}/product_name`),
  ]);
  const driver = driverPath && basename(driverPath);
  if (driver && FRAMEBUFFERS.has(driver)) return undefined;
  const vendor = (vendorId && VENDORS[vendorId]) || "other";
  const runtimeStatus = runtime?.trim() || undefined;
  const card: Omit<GpuCard, "index"> = {
    vendor, vendorId, deviceId, pciBusId: basename(dev), driver, runtimeStatus, processes: [],
    model: product?.trim() || (vendorId && deviceId ? `PCI ${vendorId}:${deviceId}` : basename(dev)),
  };
  if (runtimeStatus === "suspended") return card;
  const at = (file: string) => deps.read(`${dev}/${file}`).then(num);
  const [busy, used, total, sensors] = await Promise.all([at("gpu_busy_percent"), at("mem_info_vram_used"), at("mem_info_vram_total"), hwmon(deps, dev)]);
  return { ...card, utilizationPct: busy, memoryUsedBytes: used, memoryTotalBytes: total, ...sensors };
}

const NV_GPU_FIELDS = "pci.bus_id,name,driver_version,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit,fan.speed";
const NV_APP_FIELDS = "gpu_bus_id,pid,process_name,used_memory";

/** nvidia-smi CSV does not quote; only a name can hold ", ", so take fixed fields from both ends. */
function csv(line: string, before: number, after: number): string[] | undefined {
  const f = line.split(", ");
  if (f.length < before + after + 1) return undefined;
  return [...f.slice(0, before), f.slice(before, f.length - after).join(", "), ...f.slice(f.length - after)];
}

export interface NvidiaGpu {
  pciBusId: string;
  model: string;
  driverVersion?: string;
  utilizationPct?: number;
  memoryUsedBytes?: number;
  memoryTotalBytes?: number;
  temperatureC?: number;
  powerW?: number;
  powerLimitW?: number;
  fanPct?: number;
}

export function parseNvidiaGpus(lines: string[]): NvidiaGpu[] {
  return lines.flatMap(line => {
    const f = csv(line, 1, 8);
    if (!f) return [];
    const [bus, name, driver, util, used, total, temp, power, limit, fan] = f;
    const known = driver?.trim();
    return [{ pciBusId: normalizeBusId(bus!), model: name!.trim(), driverVersion: known && !known.startsWith("[") ? known : undefined,
      utilizationPct: num(util), memoryUsedBytes: scale(num(used), MIB), memoryTotalBytes: scale(num(total), MIB),
      temperatureC: num(temp), powerW: num(power), powerLimitW: num(limit), fanPct: num(fan) }];
  });
}

export function parseNvidiaApps(lines: string[]): (GpuProcess & { pciBusId: string })[] {
  return lines.flatMap(line => {
    const f = csv(line, 2, 1);
    const pid = num(f?.[1]);
    if (!f || pid === undefined) return [];
    return [{ pciBusId: normalizeBusId(f[0]!), pid, name: f[2]!.trim(), memoryUsedBytes: scale(num(f[3]), MIB) }];
  });
}

const defined = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

async function nvidia(deps: GpuDeps, cards: Omit<GpuCard, "index">[], warnings: string[]): Promise<void> {
  const present = cards.filter(c => c.vendor === "nvidia");
  if (!deps.available("nvidia-smi")) {
    if (present.length) warnings.push("nvidia-smi not found; NVIDIA utilization, memory, power and processes are unavailable.");
    return;
  }
  // nvidia-smi wakes a runtime-suspended card; with every NVIDIA card asleep the sysfs identity is enough.
  if (present.length && present.every(c => c.runtimeStatus === "suspended")) return;
  const base = ["nvidia-smi", "--format=csv,noheader,nounits"];
  const [gpus, apps] = await Promise.all([
    deps.run([...base, `--query-gpu=${NV_GPU_FIELDS}`]).then(parseNvidiaGpus, (e: unknown) => e as Error),
    deps.run([...base, `--query-compute-apps=${NV_APP_FIELDS}`]).then(parseNvidiaApps, (e: unknown) => e as Error),
  ]);
  if (gpus instanceof Error) {
    // Installed without an NVIDIA card ("No devices were found") is not worth a warning.
    if (present.length) warnings.push(`nvidia-smi failed (${gpus.message}); NVIDIA telemetry is unavailable.`);
    return;
  }
  for (const gpu of gpus) {
    const card = cards.find(c => c.pciBusId === gpu.pciBusId);
    const { pciBusId, ...values } = gpu;
    if (card) Object.assign(card, defined(values));
    else cards.push({ vendor: "nvidia", pciBusId, driver: "nvidia", processes: [], ...defined(values) });
  }
  if (apps instanceof Error) {
    if (gpus.length) warnings.push(`nvidia-smi --query-compute-apps failed (${apps.message}); NVIDIA processes are unavailable.`);
    return;
  }
  for (const { pciBusId, ...app } of apps) cards.find(c => c.pciBusId === pciBusId)?.processes.push(defined(app));
}

export async function gpuDevices(deps: GpuDeps): Promise<GpuView> {
  const warnings: string[] = [];
  const devices = await sysfsDevices(deps, warnings);
  const cards = (await Promise.all(devices.map(dev => readCard(deps, dev)))).filter(c => c !== undefined);
  await nvidia(deps, cards, warnings);
  cards.sort((a, b) => a.pciBusId < b.pciBusId ? -1 : a.pciBusId > b.pciBusId ? 1 : 0);
  return { cards: cards.map((card, index) => defined({ index, ...card })), warnings: warnings.sort() };
}

const text = { type: "string" } as const;
const number = { type: "number" } as const;
const bytes = { ...number, "x-hx-format": "bytes" } as const;
const percent = { ...number, "x-hx-format": "percent" } as const;
const array = (items: Schema) => ({ type: "array", items } as const);
export const gpuResponse = {
  type: "object",
  required: ["cards", "warnings"],
  properties: {
    cards: array({
      type: "object",
      required: ["index", "vendor", "model", "pciBusId", "processes"],
      properties: {
        index: number, vendor: { type: "string", enum: ["nvidia", "amd", "intel", "other"] }, vendorId: text, deviceId: text,
        model: text, pciBusId: text, driver: text, driverVersion: text, runtimeStatus: text,
        utilizationPct: percent, memoryUsedBytes: bytes, memoryTotalBytes: bytes, temperatureC: { ...number, "x-hx-format": "celsius" },
        powerW: number, powerLimitW: number, fanPct: percent,
        processes: array({ type: "object", required: ["pid", "name"], properties: { pid: number, name: text, memoryUsedBytes: bytes } }),
      },
    }),
    warnings: array(text),
  },
} as const;

/** The gpu procedures around one way to read the devices; the wire is the same on every platform. */
export const gpuProcedures = (devices: () => Promise<GpuView>) => defineModule("gpu", [
  {
    action: "devices",
    summary: "GPUs of this machine: model, driver, utilization, memory, temperature, power and processes",
    method: "GET",
    path: "/gpu",
    hx: { readOnly: true, scope: "read" },
    response: gpuResponse,
    handler: (): Promise<GpuView> => devices(),
  },
]);

export const gpuPlugin = (deps: GpuDeps) => gpuProcedures(() => gpuDevices(deps));

/** Loading this file by path (`{"modules": [".../gpu/index.ts"]}`) serves the plugin on the real machine. */
export const procedures = gpuPlugin(realGpuDeps());
