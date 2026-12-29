# secrets plugin changelog

The `secrets` official plugin (`secrets.list`, `secrets.check`, `secrets.set`,
`secrets.rm`). Until it is released on its own, its version is the hx build
version (`YYYY.MM.DD-<sha>`); each heading below is the date part of the first
build that carries the change.

## 2026.12.29

- When the host config names an `operator` and the host runs as root, the store's `git` and `sops` run as that account.

## 2026.12.28

- `forwardTo: "<node>"` (alone, instead of the store settings): this host opens no store. It checks and audits each call, then makes one request to that node, which checks and audits again.

## 2026.12.14

- Official plugin `secrets`, opt-in with `access: "secret"`: never in the
  read-only preset or a generated config, and it has no defaults. A host config
  must give `repo`, `remote`, `branch`, `files` (alias -> SOPS YAML path in the
  repository) and `ageKeyFile`, or the host refuses to start. Enable it on one
  operator host: the client never sends a secrets call to `@all` or guesses
  between two hosts.
- Write-only: `hx secrets list|check` show names and store health, never values;
  `hx secrets set --target <alias>/<key>` reads the value from a hidden prompt
  or stdin (never a flag) and `hx secrets rm --target ...` removes one. Each
  write is one commit on the remote branch, pushed and verified on the remote.
- Every call is checked with a fresh whois on the host (the node owner only,
  whatever `allowedLogins` admits; tagged nodes refused) and leaves an audit row in `$XDG_STATE_HOME/hx/audit.jsonl`:
  caller, peer, target, outcome and commit, never a value. Writes refuse to run
  when the attempt cannot be audited.
- `hx mcp` lists `secrets_list` and `secrets_check` only; `secrets set|rm` need
  `hx mcp --allow-secrets-writes`.
- The fleet host leaves it off; the fleet's own secret service is unchanged.
- `secrets.expiry` (`GET /secrets/expiry`, `hx secrets expiry [--within <days>]`):
  expiry dates kept beside secrets as plain-text SOPS metadata,
  `<key>__hx_expires_unencrypted: YYYY-MM-DD` (the fleet's `hx secret set
  --expires` convention), read from the remote branch's current commit without
  running `sops` at all. Each dated key is `expired` (date reached), `soon`
  (within `within` days, default 14, at most 365) or `ok`; `ok` is false when
  any key is expired or soon; `withoutExpiry` counts undated keys. Secret
  access and audited like the other reads; `hx mcp` serves `secrets_expiry` by
  default because it returns names and dates only.
- Files with well-formed expiry metadata are no longer refused as plain text by
  `list`, `check` and writes; a malformed date still is. `secrets rm` removes
  the key's expiry metadata with it; `secrets set` keeps it. Metadata cannot be
  written through `set` (targets ending in `_unencrypted` are refused).
