# gpu plugin changelog

The `gpu` official plugin (`gpu.devices`, `GET /gpu`). Until it is released on
its own, its version is the hx build version (`YYYY.MM.DD-<sha>`); each heading
below is the date part of the first build that carries the change.

## 2026.12.15

- Runs on macOS: `system_profiler` and IOAccelerator statistics from `ioreg`. Temperature, power and per-process use
  need root (`powermetrics`) and are reported as a warning, not as values.

## 2026.12.14

- Official plugin `gpu`, read-only, in the public host's read-only preset: every
  GPU of the machine with vendor, model, PCI bus id and driver.
- Live telemetry from sysfs (AMD and Intel: utilization, VRAM, hwmon
  temperature, power and fan) and `nvidia-smi` (NVIDIA, including compute
  processes); a missing tool or unreadable source is a warning, never an error.
- Never wakes a runtime-suspended card: its telemetry is skipped.
- Owns its real IO, so `plugins/gpu/index.ts` also loads by file path from a
  host config with nothing injected.
