# wake plugin changelog

The `wake` official plugin (`wake.targets`, `GET /wake`; `wake.send`,
`POST /wake`). Until it is released on its own, its version is the hx build
version (`YYYY.MM.DD-<sha>`); each heading below is the date part of the first
build that carries the change.

## 2026.12.14

- Official plugin `wake`, a Wake-on-LAN relay with `write` access: explicit
  opt-in, never in the read-only preset. The fleet keeps its own LAN wake relay.
- Targets come only from the host owner's settings (`targets.<name>.mac`,
  optional `broadcast` and `port` 7 or 9, `packets` 1 to 10); a caller names a
  target and can never supply a MAC or address.
- `wake.send` needs `confirm: true`, sends the magic packets as UDP broadcast
  and returns at once; check the machine later.
- Owns its real IO (`node:dgram`), so `modules/wake/index.ts` also loads by
  file path with no targets.
