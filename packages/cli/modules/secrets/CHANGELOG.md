# secrets plugin changelog

The `secrets` official plugin (`secrets.list`, `secrets.check`, `secrets.set`,
`secrets.rm`). Until it is released on its own, its version is the hx build
version (`YYYY.MM.DD-<sha>`); each heading below is the date part of the first
build that carries the change.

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
