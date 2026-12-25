# health plugin changelog

The `health` official plugin (`health.check`, `GET /health/check`). Until it is
released on its own, its version is the hx build version (`YYYY.MM.DD-<sha>`);
each heading below is the date part of the first build that carries the change.

## 2026.12.21

- Metric snapshots report an idle Intel GPU as 0% when RC6 residency runs up to 5% past the elapsed
  time between samples, instead of leaving the GPU rate empty.

## 2026.12.15

- Runs on macOS: load, memory (`kern.memorystatus_level`), swap, filesystems, failed `KeepAlive` agents of the host's
  login and uptime. Clock sync and pending reboot are omitted. Missing or unreadable launchd evidence is reported.
- Without a CPU sensor, both platforms report `unknown` instead of a successful check.

## 2026.12.14

- `cpu-temp` check: the CPU package temperature from hwmon (`coretemp`,
  `k10temp`, `zenpower`) or a CPU thermal zone; warns at 85 °C and fails at 95 °C
  (`cpuTempWarnC`, `cpuTempFailC`). A machine without a CPU sensor is `ok`.
- Official plugin `health`, the lightweight machine health check: read-only, in
  the public host's read-only preset.
- Generic Linux checks of load per CPU, available memory, swap, storage
  filesystem use, failed systemd units, clock sync, uptime and a pending reboot,
  rolled up to the worst status (`unknown` counts as `warn`).
- Each check is bounded and independent: a reader that fails or hangs makes that
  check `unknown`, never the whole answer.
- Optional settings for the load, memory and filesystem thresholds and exact
  unit names to ignore; settings never change the response schema.
- Owns its real IO, so `plugins/health/index.ts` also loads by file path from a
  host config with nothing injected.
