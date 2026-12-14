# docker plugin changelog

The `docker` official plugin (`docker.containers`, `GET /docker/containers`;
`docker.topology`, `GET /docker/topology`; `docker.logs`, `GET /docker/logs`;
`docker.action`, `POST /docker/action`). Until it is released on its own, its
version is the hx build version (`YYYY.MM.DD-<sha>`); each heading below is the
date part of the first build that carries the change.

## 2026.12.14

- Official plugin `docker`, a write plugin: explicit opt-in, never in the public
  host's read-only preset. The fleet host leaves it off. It talks to the Docker
  Engine API over its unix socket (`settings.docker.socket`, default
  `/var/run/docker.sock`; rootless Docker: `/run/user/<uid>/docker.sock`).
- Same operation ids and flags as the fleet's `docker` procedures, so the same
  commands work against either host: `docker containers`, `docker topology`,
  `docker logs --id <name> [--tail N]`, `docker action --id <name> --action
  start|stop|restart --yes`.
- Reads are unrestricted: `containers` lists every container with one live CPU
  and memory sample per running container (a sample that fails or takes over
  5 s shows null) and its published ports; `topology` adds networks, compose
  project, `depends_on`, health and how each container is exposed (`lan`,
  `local` or `internal`, from published port bindings); `logs` returns the last
  `tail` lines (default 100, at most 500). 10 s deadline per Engine read,
  replies bounded to 4 MiB.
- Log lines are redacted like the `logs` plugin (authorization headers,
  password/secret/token/api_key pairs, URL passwords, well-known token formats,
  PEM private keys, then the owner's `redact` patterns), control characters
  escaped and each line bounded.
- Changes need `confirm: true` and a container whose name is in
  `settings.docker.containers` (empty by default, so every action is refused with
  403, naming the setting, before the Engine is called). The request may name the
  container or its ID; the allowlist is checked against the inspected name and
  the action is sent to the inspected full ID. One Engine call per action (30 s
  deadline, stop and restart give the container 10 s before it is killed), never
  retried, then one re-read: the response carries `changed` (false when it was
  already in that state), `state` and `health`. Recorded in the host's audit
  sink, when it has one, before the call; an unrecordable change is refused.
- Errors: an unknown container is 404, an unreachable Engine or a socket the
  host may not open 503 with a hint, a deadline 504, any other Engine failure
  502.
- Owns its real IO, so `plugins/docker/index.ts` also loads by file path from a
  host config with nothing injected (default socket, no container allowed to
  change).
