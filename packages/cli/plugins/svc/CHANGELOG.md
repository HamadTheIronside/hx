# svc plugin changelog

The `svc` official plugin (`svc.list`, `GET /svc`; `svc.status`,
`GET /svc/status`; `svc.start`, `svc.stop`, `svc.restart`,
`POST /svc/{start,stop,restart}`). Until it is released on its own, its version
is the hx build version (`YYYY.MM.DD-<sha>`); each heading below is the date
part of the first build that carries the change.

## 2026.12.15

- Runs on macOS over the launchd agents of the host's login (`gui/<uid>`): list and status read `launchctl`, start,
  stop and restart use `kickstart` and `kill`, limited to the allowlist as on Linux.

## 2026.12.14

- Official plugin `svc`, a write plugin: explicit opt-in, never in the public
  host's read-only preset. The fleet host leaves it off and keeps its builtin
  `svc`; the wire shape (paths, `unit`, `pattern`, `confirm`, list, status and
  change responses, restart evidence) is the same, so one client works with both.
- Reads are unrestricted: `svc.list [--pattern]` and `svc.status --unit` run
  `systemctl --system --no-pager --no-ask-password` (`list-units`, `show` with
  a fixed property list), argv only, 10 s deadline, bounded output.
- Changes need `confirm: true` and a unit in the host's allowlist,
  `settings.svc.units` (empty by default, so every change is refused with 403
  until you list units). Names are normalised (`nginx` is `nginx.service`);
  templates need an instance. One `systemctl <action>` per call, 30 s deadline,
  never retried, then one re-read: the response carries the unit's `status`.
  A restart is verified by a new, running instance (503 when not).
- Errors: permission denied (hx host not root and no polkit rule) is 403, an
  unknown unit 404, a deadline 504, any other systemctl failure 502.
- Owns its real IO, so `plugins/svc/index.ts` also loads by file path from a
  host config with nothing injected (no units allowed to change).
