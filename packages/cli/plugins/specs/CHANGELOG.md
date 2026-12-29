# specs plugin changelog

The `specs` official plugin (`specs.collect`, `GET /specs`). Until it is released
on its own, its version is the hx build version (`YYYY.MM.DD-<sha>`); each heading
below is the date part of the first build that carries the change.

## 2026.12.29

- Takes the `inventory` setting of `disk` (Linux), to report a SATA port whose disk is missing.

## 2026.12.15

- Runs on macOS: `system_profiler`, `sysctl`, `ioreg` and `ifconfig`. PCI inventory and sensors need root there, so
  those sections are marked incomplete with the reason.

## 2026.12.14

- The CPU row carries `tempC`, the CPU package temperature, where the machine
  exposes a CPU sensor.
- Official plugin `specs`, read-only, in the public host's read-only preset: the
  hardware inventory of this machine (system, CPU, memory, GPU, storage,
  network, PCI, USB, sensors, displays, battery) as rows of values per section.
- Owns its real IO, so `plugins/specs/index.ts` also loads by file path from a
  host config with nothing injected. Takes no settings.
- Serial numbers and MAC addresses are redacted by default; `reveal=true`
  shows them.
- `section=<name>` returns one section; an unknown or repeated section answers
  400.
- Extracted from the fleet's hardware inventory collector, which now runs on
  this plugin with the site's expected disks.
