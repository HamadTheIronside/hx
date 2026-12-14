---
title: Plugin reference
description: Every official plugin with its commands, risk, settings, changelog and release status.
---

Official plugins are compiled into hx. Only `disk` is in a release (v0.1.0). The rest are **0.2.0, which is not released yet**: [build from source](/hx/install/#from-source) to use them.

| Plugin | Risk | Status | On with no config | Changelog |
| --- | --- | --- | --- | --- |
| [`disk`](#disk) | read-only | v0.1.0 | yes | [disk](https://github.com/HamadTheIronside/hx/blob/main/packages/cli/modules/disk/CHANGELOG.md) |
| [`specs`](#specs) | read-only | 0.2.0 | yes | [specs](https://github.com/HamadTheIronside/hx/blob/main/packages/cli/modules/specs/CHANGELOG.md) |
| [`gpu`](#gpu) | read-only | 0.2.0 | yes | [gpu](https://github.com/HamadTheIronside/hx/blob/main/packages/cli/modules/gpu/CHANGELOG.md) |
| [`health`](#health) | read-only | 0.2.0 | yes | [health](https://github.com/HamadTheIronside/hx/blob/main/packages/cli/modules/health/CHANGELOG.md) |
| [`logs`](#logs) | read-only | 0.2.0 | yes, no unit allowed | [logs](https://github.com/HamadTheIronside/hx/blob/main/packages/cli/modules/logs/CHANGELOG.md) |
| [`power`](#power) | mutating | 0.2.0 | no | [power](https://github.com/HamadTheIronside/hx/blob/main/packages/cli/modules/power/CHANGELOG.md) |
| [`wake`](#wake) | mutating | 0.2.0 | no | [wake](https://github.com/HamadTheIronside/hx/blob/main/packages/cli/modules/wake/CHANGELOG.md) |
| [`gap`](#gap) | mutating | 0.2.0 | no | [gap](https://github.com/HamadTheIronside/hx/blob/main/packages/cli/modules/gap/CHANGELOG.md) |
| [`svc`](#svc) | mutating | 0.2.0 | no | [svc](https://github.com/HamadTheIronside/hx/blob/main/packages/cli/modules/svc/CHANGELOG.md) |
| [`docker`](#docker) | mutating | 0.2.0 | no | [docker](https://github.com/HamadTheIronside/hx/blob/main/packages/cli/modules/docker/CHANGELOG.md) |
| [`jobs`](#jobs) | mutating | 0.2.0 | no | [jobs](https://github.com/HamadTheIronside/hx/blob/main/packages/cli/modules/jobs/CHANGELOG.md) |
| [`secrets`](#secrets) | sensitive | 0.2.0 | no | [secrets](https://github.com/HamadTheIronside/hx/blob/main/packages/cli/modules/secrets/CHANGELOG.md) |
| [`audit`](#audit) | sensitive | 0.2.0 | no | [audit](https://github.com/HamadTheIronside/hx/blob/main/packages/cli/modules/audit/CHANGELOG.md) |

Enable a plugin on the host it should run on, then restart that host:

```sh
hx plugin enable <name>      # 0.2.0; shows what a mutating plugin allows and asks
hx plugin disable <name>
```

With v0.1.0, or by hand, add the name to `"plugins"` in the [host config](/hx/docs/configuration/). A plugin's version is the hx build version; each changelog heading is the date of the first build with the change.

## disk

`hx disk usage [--all]`: filesystems, pools and physical disks. `--all` adds pseudo filesystems and every dataset. It does not wake a sleeping SATA disk.

## specs

`hx specs collect [--section <name>] [--reveal]`: hardware inventory (system, CPU, memory, GPU, storage, network, PCI, USB, sensors, displays, battery). Serial numbers and MAC addresses are redacted unless `--reveal`.

## gpu

`hx gpu devices`: each GPU's model and driver, with utilisation, memory, temperature and power where readable, and NVIDIA compute processes. A runtime-suspended card is not woken.

## health

`hx health check`: load, memory, swap, filesystems, failed systemd units, clock sync, uptime and pending reboot, rolled up to the worst status. [Thresholds](/hx/docs/configuration/#plugin-settings) are configurable.

## logs

`hx logs read --unit <name>` and `hx logs follow --unit <name>`, with `--since` (`1h`, or a date), `--lines` (up to 2000), `--grep` (plain text) and `--priority` (0 to 7).

- Reads only units in `settings.logs.units`. A bare name means `<name>.service`. Until you list units, every request answers `403`.
- Credentials are redacted on the host before anything leaves it, and `--grep` matches the redacted text. Redaction is pattern matching and can miss a secret. Add your own patterns in `settings.logs.redact`.
- `follow` streams for up to five minutes or 2000 entries.
- The host user must be able to read the journal: root, or a member of `systemd-journal`.

```json
{"schemaVersion": 2, "plugins": ["logs"], "settings": {"logs": {"units": ["jellyfin", "nginx"]}}}
```

## power

`hx power plan --action suspend` checks inhibitors, local sessions and running writes, and returns a one-time token valid for 60 seconds. `hx power apply --token <token>` rechecks, logs to syslog and schedules the action. Only `suspend` is allowed unless `settings.power.actions` names more. `--force` overrides busy or unknown checks, never a blocked one.

## wake

`hx wake targets` lists the machines in `settings.wake.targets`; `hx wake send --target <name>` broadcasts the magic packet. A caller names a target and can't supply an address.

## gap

`hx gap add --title <text>`, `gap list`, `gap show --id <id>` and `gap close --id <id>`: notes about what hx is missing, kept in one owner-only file on the host (`$XDG_STATE_HOME/hx/gaps.json`). Nothing is sent anywhere else.

## svc

`hx svc list [--pattern <glob>]`, `svc status --unit <name>`, and `svc start`, `stop` or `restart --unit <name>`.

- Listing and status work for any unit. Changes work only for units in `settings.svc.units`, which is empty until you fill it.
- One `systemctl` call, never retried, then the unit's new state. A restart is verified.
- The host must be root or have a polkit rule for changes, else they answer `403`.

```json
{"schemaVersion": 2, "plugins": ["svc"], "settings": {"svc": {"units": ["nginx"]}}}
```

Short forms (0.2.0): `hx @nas svc restart nginx`, `hx @nas svc list 'nginx*'`, and for journals `hx @nas logs nginx -f -n 200 --since 1h`. They expand to the commands above; the host still validates every flag and a change still asks first.

## docker

`hx docker containers` (live CPU, memory and published ports), `docker topology` (networks, compose project, dependencies, health and whether each container is reachable on the LAN, locally or only internally), `docker logs --id <name> [--tail N]` (default 100 lines, at most 500) and `docker action --id <name> --action start|stop|restart`.

- Talks to the Docker Engine over its socket: `settings.docker.socket`, default `/var/run/docker.sock` (rootless: `/run/user/<uid>/docker.sock`). The host user must be able to open it.
- Reads cover every container. Log lines are redacted like `logs`, plus `settings.docker.redact`.
- Actions work only for containers named in `settings.docker.containers`, which is empty until you fill it. One Engine call, never retried, then the container's new state and whether it changed.

```json
{"schemaVersion": 2, "plugins": ["docker"], "settings": {"docker": {"containers": ["jellyfin"]}}}
```

## jobs

`hx jobs list [--pattern <glob>]`, `jobs status --timer <name>` and `jobs run --timer <name>`, for systemd timers.

- Listing and status work for any timer: schedule, next and last run, last result and duration. `status` also says whether `run` would refuse the timer now, and why.
- `run` starts the timer's service now, only for timers in `settings.jobs.timers` (empty until you fill it; a bare name means `<name>.timer`) and only for a loaded, idle `Type=oneshot` service (`409` otherwise). One `systemctl start --no-block`, never retried, then a re-read that must show the run.
- The host must be root or have a polkit rule to run a timer, else it answers `403`.

```json
{"schemaVersion": 2, "plugins": ["jobs"], "settings": {"jobs": {"timers": ["backup"]}}}
```

## secrets

Write-only secrets in [SOPS](https://github.com/getsops/sops) YAML files in a Git repository, on one operator host.

| Command | Does |
| --- | --- |
| `hx secrets list` | Names, never values. |
| `hx secrets check` | Whether each file is present, encrypted and decryptable. |
| `hx secrets set --target <alias>/<key>` | Reads the value from a hidden prompt or stdin, never a flag. One verified commit on the remote branch. |
| `hx secrets rm --target <alias>/<key>` | Removes one, and its expiry date, as a commit. |
| `hx secrets expiry [--within <days>]` | Expiry dates kept beside secrets (`<key>__hx_expires_unencrypted`): `expired`, `soon` (default 14 days) or `ok`. Reads metadata only; nothing is decrypted. |

It has no defaults, so `hx plugin enable` and `hx init` refuse it. Configure it by hand:

```json
{
  "schemaVersion": 2,
  "plugins": ["secrets"],
  "settings": {"secrets": {
    "repo": "/srv/secrets-repo",
    "remote": "origin",
    "branch": "main",
    "files": {"app": "secrets/app.yaml"},
    "ageKeyFile": "/srv/keys/age.txt"
  }}
}
```

- The host needs `git` and `sops`, write access to the checkout and read access to the age identity. Under the [`hx` service user](/hx/docs/host-setup/#run-at-boot) both must sit in a place that user can write, such as `/var/lib/hx`.
- Every call gets a fresh Tailscale whois and admits only the node's owner, whatever `allowedLogins` says. Tagged nodes are refused.
- Every call leaves an audit row in `$XDG_STATE_HOME/hx/audit.jsonl`: caller, peer, target, outcome and commit, never a value. A write is refused if it can't be audited.
- The client never sends it to `@all`, and `hx mcp` exposes `set` and `rm` only with `--allow-secrets-writes`.
- Anything running on one of your signed-in devices has this access. Read the [trust model](/hx/security/).

## audit

`hx @node audit list --since 24h`, or the short form `hx @node audit`: the host's audit log (`$XDG_STATE_HOME/hx/audit.jsonl`), newest first. It holds the rows `secrets` writes and refused secret-access calls. Filters: `--since` (duration or ISO 8601), `--actor`, `--procedure`, `--outcome` and `--limit` (default 100, at most 500).

- Node owner only, like `secrets`: a fresh whois per call, tagged nodes and `allowedLogins` refused, never sent to `@all`.
- It is sensitive, so it isn't in the read-only preset and `hx plugin enable audit` asks first.
- One request reads at most the newest 4 MiB; `more` says older rows may exist.
