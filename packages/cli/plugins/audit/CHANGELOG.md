# audit plugin changelog

The `audit` official plugin (`audit.list`, `GET /audit`). Until it is released on
its own, its version is the hx build version (`YYYY.MM.DD-<sha>`); each heading
below is the date part of the first build that carries the change.

## 2026.12.15

- Reject invalid outcome filters before reading audit records.

## 2026.12.14

- Official plugin `audit`, opt-in: read the host's audit log
  (`$XDG_STATE_HOME/hx/audit.jsonl`, the rows the `secrets` plugin and refused
  secret-access calls leave) with `hx @node audit --since 24h`. Filters:
  `--since` (duration or ISO 8601), `--actor`, `--procedure`, `--outcome`,
  `--limit` (default 100, at most 500). Newest first.
- Owner-only, like a secrets call: fresh whois per request, tagged nodes and
  `allowedLogins` refused, never sent to `@all`. It is `sensitive`, so it is not
  in the read-only preset and enabling it asks for confirmation.
- One request reads at most the newest 4 MiB; `more` says older rows may exist.
- `power` intents go to the system journal (`hx-power`), not to this file.
- The fleet host leaves it off; the fleet's own audit service is unchanged.
