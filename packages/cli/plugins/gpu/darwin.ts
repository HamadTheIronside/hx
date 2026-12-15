// macOS backend of the gpu plugin: identity from system_profiler, live load and memory from the IOAccelerator
// PerformanceStatistics in ioreg. Same wire as Linux. Temperature and power need root (powermetrics), so they stay absent.
import { gpuProcedures, gpuSettings, type GpuCard, type GpuVendor, type GpuView } from "./index.ts";
import { isDict, parsePlist, type PlistDict, type PlistValue } from "./plist.ts";

export interface DarwinGpuDeps {
  /** stdout of a bounded command; throws when it fails or times out. */
  run: (argv: string[]) => Promise<string>;
}

export const DARWIN_GPU_COMMANDS = {
  profiler: ["/usr/sbin/system_profiler", "-json", "SPDisplaysDataType"],
  accelerators: ["/usr/sbin/ioreg", "-r", "-d", "1", "-w", "0", "-c", "IOAccelerator", "-a"],
  memsize: ["/usr/sbin/sysctl", "-n", "hw.memsize"],
} as const;

export const ROOT_ONLY_WARNING = "GPU temperature, power and per-process use need root (powermetrics); not reported.";

const VENDORS: Record<string, GpuVendor> = { "10de": "nvidia", "1002": "amd", "8086": "intel" };
const str = (v: unknown) => typeof v === "string" && v.trim() ? v.trim() : undefined;
const int = (v: unknown) => typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : undefined;
const hexId = (v: unknown) => str(v) && /0x([\da-f]{4})/i.exec(String(v))?.[1]?.toLowerCase();
/** "8 GB" or "1536 MB" (system_profiler counts in binary units). */
const size = (v: unknown) => {
  const m = /^(\d+(?:\.\d+)?)\s*([MGT])B$/i.exec(str(v) ?? "");
  return m ? Math.round(Number(m[1]) * 1024 ** ("MGT".indexOf(m[2]!.toUpperCase()) + 2)) : undefined;
};
const defined = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

export interface DarwinGpu {
  model: string;
  vendor: GpuVendor;
  apple: boolean;
  vendorId?: string;
  deviceId?: string;
  bus: string;
  cores?: number;
  metal?: string;
  vramBytes?: number;
}

/** GPUs of `system_profiler -json SPDisplaysDataType`. */
export function parseDisplaysGpus(json: string): DarwinGpu[] {
  try { return displaysGpus((JSON.parse(json) as { SPDisplaysDataType?: unknown }).SPDisplaysDataType); } catch { return []; }
}

/** GPUs of a parsed SPDisplaysDataType array; shared with the specs plugin. */
export function displaysGpus(items: unknown): DarwinGpu[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap((g: Record<string, unknown>) => {
    if (typeof g !== "object" || g === null) return [];
    const model = str(g.sppci_model) ?? str(g._name);
    if (!model || (g.sppci_device_type !== undefined && g.sppci_device_type !== "spdisplays_gpu")) return [];
    const vendorName = str(g.spdisplays_vendor) ?? "";
    const vendorId = hexId(g["spdisplays_vendor-id"]) ?? hexId(vendorName);
    const vendor = (vendorId && VENDORS[vendorId])
      || (/nvidia/i.test(vendorName) ? "nvidia" : /\b(amd|ati)\b|_amd$|_ati$/i.test(vendorName) ? "amd" : /intel/i.test(vendorName) ? "intel" : "other");
    const metal = /metal(\d+)$/i.exec(str(g.spdisplays_mtlgpufamilysupport) ?? "")?.[1];
    return [defined({
      model, vendor, apple: /apple/i.test(vendorName), vendorId, deviceId: hexId(g["spdisplays_device-id"]),
      bus: (str(g.sppci_bus) ?? "unknown").replace(/^spdisplays_/, "").replace(/^builtin$/, "built-in"),
      cores: int(g.sppci_cores), metal: metal ? `Metal ${metal}` : undefined, vramBytes: size(g.spdisplays_vram ?? g._spdisplays_vram),
    })];
  });
}

export interface Accelerator {
  driver?: string;
  model?: string;
  cores?: number;
  utilizationPct?: number;
  memoryUsedBytes?: number;
}

/** IOAccelerator services of `ioreg -a` and their PerformanceStatistics. */
export function parseAccelerators(xml: string): Accelerator[] {
  const root = parsePlist(xml);
  const list: PlistValue[] = Array.isArray(root) ? root : isDict(root) ? [root] : [];
  return list.filter(isDict).map((s: PlistDict) => {
    const stats = isDict(s.PerformanceStatistics) ? s.PerformanceStatistics : {};
    return defined({ driver: str(s.IOClass), model: str(s.model), cores: int(s["gpu-core-count"]),
      utilizationPct: int(stats["Device Utilization %"]), memoryUsedBytes: int(stats["In use system memory"]) ?? int(stats["Alloc system memory"]) });
  });
}

export async function gpuDarwinDevices(deps: DarwinGpuDeps): Promise<GpuView> {
  const warnings: string[] = [];
  const fail = (what: string) => (e: unknown) => { warnings.push(`${what} failed (${(e as Error).message}).`); return undefined; };
  const [profile, accel, memsize] = await Promise.all([
    deps.run([...DARWIN_GPU_COMMANDS.profiler]).catch(fail("system_profiler SPDisplaysDataType")),
    deps.run([...DARWIN_GPU_COMMANDS.accelerators]).catch(fail("ioreg IOAccelerator")),
    deps.run([...DARWIN_GPU_COMMANDS.memsize]).catch(fail("sysctl hw.memsize")),
  ]);
  const gpus = profile === undefined ? [] : parseDisplaysGpus(profile);
  const accelerators = accel === undefined ? [] : parseAccelerators(accel);
  const unified = int(memsize?.trim());
  const seen = new Map<string, number>();
  const cards = gpus.map((gpu, index): GpuCard => {
    // Apple silicon names the accelerator after the chip; otherwise only a lone GPU pairs with a lone accelerator.
    const a = accelerators.find(x => x.model === gpu.model) ?? (gpus.length === 1 && accelerators.length === 1 ? accelerators[0] : undefined);
    const n = (seen.get(gpu.bus) ?? 0) + 1;
    seen.set(gpu.bus, n);
    const cores = gpu.cores ?? a?.cores;
    const detail = [cores ? `${cores}-core GPU` : undefined, gpu.metal].filter(Boolean).join(", ");
    return defined({
      index, vendor: gpu.vendor, vendorId: gpu.vendorId, deviceId: gpu.deviceId,
      model: detail ? `${gpu.model} (${detail})` : gpu.model,
      pciBusId: n > 1 ? `${gpu.bus}-${n}` : gpu.bus, driver: a?.driver,
      utilizationPct: a?.utilizationPct,
      // Unified memory: the GPU draws on system memory, so its total is the machine's.
      memoryUsedBytes: gpu.apple ? a?.memoryUsedBytes : undefined,
      memoryTotalBytes: gpu.apple ? unified : gpu.vramBytes,
      processes: [],
    });
  });
  if (cards.length) warnings.push(ROOT_ONLY_WARNING);
  return { cards, warnings: warnings.sort() };
}

export const gpuDarwinPlugin = (deps: DarwinGpuDeps, settings?: unknown) => {
  gpuSettings(settings);
  return gpuProcedures(() => gpuDarwinDevices(deps));
};
