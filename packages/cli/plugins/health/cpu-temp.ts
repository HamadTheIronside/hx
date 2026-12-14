// CPU temperature from sysfs, shared by the health and specs plugins: the CPU driver's hwmon chip, else a CPU
// thermal zone. Board and ACPI sensors are never used in its place.

export interface SensorDeps {
  read: (path: string) => Promise<string | undefined>;
  list: (path: string) => Promise<string[]>;
}

/** `tempC` is missing when a CPU sensor exists but cannot be read. */
export interface CpuTemp { tempC?: number; sensor: string }

const CPU_CHIP = /^(?:coretemp|k10temp|zenpower|cpu_?thermal)$/i;
const CPU_ZONE = /^(?:x86_pkg_temp|(?:cpu|soc)\d*[-_]?thermal)$/i;
/** Whole-package labels, most accurate first; a chip with neither reports its hottest input. */
const PACKAGE_LABELS = [/^(?:Package id \d+|Tdie)$/, /^Tctl$/];

const celsius = (raw: string | undefined) => {
  const value = /^\s*\d+\s*$/.test(raw ?? "") ? Number(raw) / 1000 : Number.NaN;
  return value > 0 && value <= 150 ? value : undefined;
};
const hottest = (values: (number | undefined)[]) => {
  const known = values.filter((v) => v !== undefined);
  return known.length ? Math.max(...known) : undefined;
};

async function fromHwmon(deps: SensorDeps): Promise<CpuTemp[]> {
  const root = "/sys/class/hwmon";
  return (await Promise.all((await deps.list(root)).map(async (id) => {
    const dir = `${root}/${id}`;
    const name = (await deps.read(`${dir}/name`))?.trim();
    if (!name || !CPU_CHIP.test(name)) return [];
    const inputs = await Promise.all((await deps.list(dir)).filter((file) => /^temp\d+_input$/.test(file)).map(async (file) => ({
      label: (await deps.read(`${dir}/${file.replace("input", "label")}`))?.trim() ?? "",
      tempC: celsius(await deps.read(`${dir}/${file}`)),
    })));
    const preferred = PACKAGE_LABELS.map((label) => inputs.filter((i) => label.test(i.label))).find((found) => found.length);
    return [{ sensor: name, tempC: hottest((preferred ?? inputs).map((i) => i.tempC)) }];
  }))).flat();
}

async function fromThermalZones(deps: SensorDeps): Promise<CpuTemp[]> {
  const root = "/sys/class/thermal";
  const zones = (await deps.list(root)).filter((id) => /^thermal_zone\d+$/.test(id));
  return (await Promise.all(zones.map(async (id) => {
    const type = (await deps.read(`${root}/${id}/type`))?.trim();
    if (!type || !CPU_ZONE.test(type)) return [];
    return [{ sensor: type, tempC: celsius(await deps.read(`${root}/${id}/temp`)) }];
  }))).flat();
}

/** The hottest CPU package; undefined when the machine exposes no CPU sensor (most VMs). */
export async function cpuTemperature(deps: SensorDeps): Promise<CpuTemp | undefined> {
  let found = await fromHwmon(deps);
  if (!found.some((s) => s.tempC !== undefined)) found = [...await fromThermalZones(deps), ...found];
  return found.sort((a, b) => (b.tempC ?? -1) - (a.tempC ?? -1))[0];
}
