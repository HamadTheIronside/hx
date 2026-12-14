# gap plugin changelog

The `gap` official plugin (`gap.add`, `gap.list`, `gap.show`, `gap.close`).
Until it is released on its own, its version is the hx build version
(`YYYY.MM.DD-<sha>`); each heading below is the date part of the first build
that carries the change.

## 2026.12.14

- Official plugin `gap`, opt-in and mutating (`access: "write"`, not in the
  read-only preset): note missing hx features on a host with
  `hx gap add --title ...`, then `hx gap list|show|close`.
- Local store only: one owner-only JSON file, `$XDG_STATE_HOME/hx/gaps.json`
  (default `~/.local/state/hx/gaps.json`), replaced atomically; writes on one
  host are serialized. No GitHub or operator coupling.
- `show` and `close` take a UUID or a unique prefix of at least 4 characters.
- The fleet host leaves it off; the fleet's own gap service is unchanged.
