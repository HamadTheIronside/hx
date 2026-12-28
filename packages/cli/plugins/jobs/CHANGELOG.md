# jobs plugin changelog

The `jobs` official plugin (`jobs.list`, `GET /jobs`; `jobs.status`,
`GET /jobs/status`; `jobs.run`, `POST /jobs/run`). Until it is released on its
own, its version is the hx build version (`YYYY.MM.DD-<sha>`); each heading
below is the date part of the first build that carries the change.

## 2026.12.28

- Lists the jobs that plugin files declare (`export const jobs`) beside the OS timers: `service` shows the job's
  summary and `status` has `type: "plugin"`. `jobs.run` starts one after `confirm: true` without an allowlist
  and answers 409 while it is running.

## 2026.12.15

- An incomplete launch agent inventory reports an error instead of silently omitting jobs.
- Runs on macOS: scheduled launchd agents (`StartInterval`, `StartCalendarInterval`) of the host's login. `jobs.run`
  kicks an allowlisted idle job once; launchd keeps no next or last run time, so those fields are null.

## 2026.12.14

- Official plugin `jobs`, a write plugin: explicit opt-in, never in the public
  host's read-only preset. The fleet host leaves it off and keeps its fleet-wide
  `hx jobs` (systemd and Hermes schedulers across nodes).
- Reads are unrestricted: `jobs.list [--pattern]` and `jobs.status --timer`
  run `systemctl --system --no-pager --no-ask-password` (`list-timers --all
  --output=json`, `show --timestamp=unix` with fixed property lists), argv
  only, 10 s deadline, bounded output. Each timer shows its service, schedule
  (`OnCalendar=` / `OnUnitActive=` expressions and jitter), next and last run,
  last result and duration; `status` adds the service state, whether the timer
  is allowlisted and why `jobs.run` would refuse it now (`runBlocked`).
- `jobs.run` needs `confirm: true` and a timer in the host's allowlist,
  `settings.jobs.timers` (empty by default, so every run is refused with 403
  until you list timers; a bare name is a `.timer`). Only a loaded, idle
  `Type=oneshot` service without `RemainAfterExit` or `RefuseManualStart` is
  started (409 otherwise; long-running services belong to `svc`). One
  `systemctl start --no-block --job-mode=fail` per call, 15 s deadline, never
  retried, one run at a time per timer, then one re-read: the run counts as
  started only when a queued/active job or a new invocation is read back
  (502 otherwise: check `jobs status` before trying again).
- Errors: permission denied (hx host not root and no polkit rule) is 403, an
  unknown timer 404, a deadline 504, any other systemctl failure 502.
- Is self-contained and loads by file path from a host config with nothing
  injected (no timers allowed to run).
