# power plugin changelog

The `power` official plugin (`power.plan`, `GET /power`; `power.apply`,
`POST /power`). Until it is released on its own, its version is the hx build
version (`YYYY.MM.DD-<sha>`); each heading below is the date part of the first
build that carries the change.

## 2026.12.28

- `checks`: extra idle checks. `{name, command}` is idle when the program exits 0; `{name, process}` is busy while a `ps` line matches the regular expression. Both show in the plan and `force` may override them.

## 2026.12.15

- Runs on macOS: suspend is `pmset sleepnow`; reboot and poweroff go through System Events (`osascript`) and need
  Automation allowed for hx once. Checks read `pmset` assertions, input idle time and transfer processes.

## 2026.12.14

- Official plugin `power`, a write plugin: explicit opt-in, never in the public
  host's read-only preset. The fleet keeps its own `power.sleep` builtin.
- `power.plan` checks logind support, blocking systemd inhibitors, local user
  sessions active in the last ten minutes, other hx writes and file transfers,
  and returns a one-time token bound to the caller and the action (60 seconds).
- `power.apply` rechecks, refuses changed checks, audits to syslog (`hx-power`)
  before anything runs and schedules `systemctl --check-inhibitors=yes` a few
  seconds out with `systemd-run`. `force` overrides busy or unknown checks,
  never a blocked one.
- Settings: `protected` refuses every action, `actions` (default `suspend`
  only; reboot and poweroff are opt-in), `delaySeconds` (1 to 300, default 3).
- Owns its real IO, so `plugins/power/index.ts` also loads by file path from a
  host config with nothing injected (suspend only).
