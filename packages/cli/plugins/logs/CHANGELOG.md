# logs plugin changelog

The `logs` official plugin (`logs.read`, `GET /logs`; `logs.follow`,
`GET /logs/follow`). Until it is released on its own, its version is the hx
build version (`YYYY.MM.DD-<sha>`); each heading below is the date part of the
first build that carries the change.

## 2026.12.15

- Runs on macOS over unified logging (`log show`, `log stream`): a unit with a dot is a subsystem, otherwise a process
  name. Second windows and priority limits are exact. Follow rejects historical windows.
- Both platforms default to the sole allowed unit. With multiple units, name one explicitly.

## 2026.12.14

- Official plugin `logs`, the systemd journal: read-only, in the public host's
  read-only preset. The fleet host keeps its own builtin `logs`.
- Safe by default: `units` (default none) lists the units whose journal may be
  read; until it is set every request is refused with 403 and the setting to
  add. A request names one allowed unit (`nginx` means `nginx.service`), never
  the whole journal.
- Same wire shape as the fleet's builtin logs (query `unit`, `since`, `lines`,
  `grep`, `priority`; lines `{timestamp, unit, priority, message}`), so the
  same client commands work on either host.
- Every message is redacted before it leaves the host: authorization headers,
  bearer/basic credentials, `password=`/`secret=`/`token=`/`api_key=` style
  pairs and JSON keys, URL passwords, GitHub, Tailscale, Slack and AWS keys,
  JWTs and PEM private keys, plus the owner's `redact` patterns (validated,
  compiled once). Terminal control characters are escaped.
- `grep` matches the redacted text, so a search cannot probe redacted values.
- `logs.follow` streams server-sent events with a `: ping` every 15 seconds,
  ends after five minutes or 2000 entries, sends `event: error` when the journal
  fails and stops journalctl when the client disconnects.
- Owns its real IO, so `plugins/logs/index.ts` also loads by file path from a
  host config with nothing injected.
