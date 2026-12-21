---
title: Plugin reference
description: Every official plugin with its commands, risk, settings and changelog.
---

Official plugins are compiled into hx. This table is generated from the catalog of this version.

<!-- generated:plugins reference -->
| Plugin | Risk | Commands | Runs on | Enable |
| --- | --- | --- | --- | --- |
| [`disk`](#disk) | read-only | `disk usage` | Linux, macOS | on by default |
| [`specs`](#specs) | read-only | `specs collect` | Linux, macOS | on by default |
| [`gpu`](#gpu) | read-only | `gpu devices` | Linux, macOS | on by default |
| [`health`](#health) | read-only | `health check` | Linux, macOS | on by default |
| [`logs`](#logs) | read-only | `logs read\|follow` | Linux, macOS | on by default |
| [`power`](#power) | mutating | `power plan\|apply` | Linux, macOS | `hx plugin enable power` |
| [`wake`](#wake) | mutating | `wake targets\|send` | Linux, macOS | `hx plugin enable wake` |
| [`gap`](#gap) | mutating | `gap add\|list\|show\|close` | Linux, macOS | `hx plugin enable gap` |
| [`secrets`](#secrets) | sensitive | `secrets list\|check\|expiry\|set\|rm` | Linux, macOS | host config |
| [`svc`](#svc) | mutating | `svc list\|status\|start\|stop\|restart` | Linux, macOS | `hx plugin enable svc` |
| [`docker`](#docker) | mutating | `docker containers\|topology\|logs\|action` | Linux, macOS | `hx plugin enable docker` |
| [`jobs`](#jobs) | mutating | `jobs list\|status\|run` | Linux, macOS | `hx plugin enable jobs` |
| [`audit`](#audit) | sensitive | `audit list` | Linux, macOS | `hx plugin enable audit` |
| [`inbox`](#inbox) | mutating | `inbox add\|upload\|uploadStatus\|list\|show\|get\|rm\|clear` | Linux, macOS | `hx plugin enable inbox` |
| [`exec`](#exec) | sensitive | `exec run` | Linux, macOS | `hx plugin enable exec` |
<!-- /generated:plugins -->

Enable a plugin on the host it should run on, then restart that host:

```sh
hx plugin enable <name>      # shows what a mutating plugin allows and asks
hx plugin disable <name>
```

Or add the name to `"plugins"` in the [host config](/hx/docs/configuration/) by hand. A plugin's version is the hx version it ships in.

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

Short forms: `hx @nas svc restart nginx`, `hx @nas svc list 'nginx*'`, and for journals `hx @nas logs nginx -f -n 200 --since 1h`. They expand to the commands above; the host still validates every flag and a change still asks first.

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

## inbox

One place on a host for texts and files, reachable from every device and by agents: `hx @node inbox add`, then `list`, `show`, `get`, `rm` and `clear`.

```sh
hx @node inbox add "call the landlord" --yes     # or: cat notes | hx @node inbox add - --yes
hx @node inbox add --file ./scan.pdf --yes       # resumes with --id after an interruption
hx @node inbox list                              # newest first; --kind text|file, --limit, --before <cursor>
hx @node inbox show --id 3f9a                    # UUID or a unique prefix (4+ characters)
hx @node inbox get --id 3f9a --out ./scan.pdf    # never overwrites
hx @node inbox rm --id 3f9a --yes
hx @node inbox clear --older-than 30d --yes      # or --all
```

- **No size limit and no expiry.** hx sets no file, total, item or age limit, and nothing is removed until you remove it. A full disk fails new items with `storage_full` and deletes nothing. Unfinished uploads stay until `rm` of their full ID or `clear --all`.
- **Text over 256 KiB** from stdin is sent as a `.txt` file, so nothing is refused.
- **Sending twice adds nothing.** The sender makes the item ID, so repeating a call with the same `--id` is harmless. Uploads resume from where they stopped, and `get` accepts `Range`.
- **Errors** carry a `code`: `not_found`, `conflict`, `bad_request`, `too_large`, `busy` (at most four uploads at once; the client retries), `storage_full`, `store_unavailable` or `index_invalid`.
- `hx mcp` serves `add`, `list`, `show`, `rm` and `clear`; moving files needs `--allow-files`.
- It writes, so it is off until `hx plugin enable inbox`, and it asks before every write. Anyone you admit with `read` can read the **whole** inbox, and anyone with `write` can fill the disk. Items are not encrypted by hx: keep secrets in [`secrets`](#secrets).

### Backends

The default store is a folder on the host, `$XDG_STATE_HOME/hx/inbox`. Every item is a real file under `items/` and `inbox.json` holds only metadata. An invalid or missing index is refused (`index_invalid`) and nothing is changed. `inbox.previous.json` is the version before the last change.

```json
{"schemaVersion": 2, "plugins": ["inbox"], "settings": {"inbox": {"store": {"type": "folder", "path": "/srv/inbox"}}}}
```

To keep the inbox in Nextcloud, or on another WebDAV server that gives ETags:

```json
{
  "schemaVersion": 2,
  "plugins": ["inbox"],
  "settings": {"inbox": {"store": {
    "type": "webdav",
    "url": "https://cloud.example.com/remote.php/dav/files/hx-inbox/HX%20Share/",
    "username": "hx-inbox",
    "passwordFile": "/etc/hx/inbox-password"
  }}}
}
```

- Give the host its own account, with an app password and no quota. To read the folder from your own account without breaking it, share it to that account read-only.
- The password is read from its file for each request, never from the config. The file must not be readable by every user (`chmod 600`). A plain `http` URL also needs `"allowHttp": true`, because the password crosses the network unencrypted. Redirects and `HTTP_PROXY` are not followed.
- The index is replaced only if nobody changed it (`If-Match`). A lost or locked write is read again and retried, then answered with `conflict`. A write the server never confirmed is reported as uncertain: run `hx inbox list` before repeating it.
- On Nextcloud, files over 10 MiB use chunked upload, held one chunk at a time on the host's disk under `$XDG_STATE_HOME/hx/inbox-webdav`. Nextcloud drops an unfinished upload after 24 hours without activity; it then starts again from zero. Other WebDAV servers get one PUT per file, so the host first needs disk space for the whole file and the server must accept it in one request.
- Removed items go to the server's trash when it has one, and keep using disk space until it is emptied. The folder backend deletes permanently. To recover the index, restore an earlier version of `inbox.json` on the server.

Every `add`, `upload`, `rm` and `clear` leaves an [audit](#audit) row with caller, item ID and outcome (`attempted`, `published`, `failed` or `refused`), never text, titles or filenames.

## audit

`hx @node audit list --since 24h`, or the short form `hx @node audit`: the host's audit log (`$XDG_STATE_HOME/hx/audit.jsonl`), newest first. It holds the rows `secrets` and `inbox` write and refused secret-access calls. Filters: `--since` (duration or ISO 8601), `--actor`, `--procedure`, `--outcome` and `--limit` (default 100, at most 500).

- Node owner only, like `secrets`: a fresh whois per call, tagged nodes and `allowedLogins` refused, never sent to `@all`.
- It is sensitive, so it isn't in the read-only preset and `hx plugin enable audit` asks first.
- One request reads at most the newest 4 MiB; `more` says older rows may exist.

## exec

`hx @node run -- <command>` on a node that can't serve Tailscale SSH (the macOS Tailscale app, Windows). On such a node, `run` sends the command to the node's hx host instead, which runs it and streams its output and exit status back. Nodes that serve Tailscale SSH keep using it. hx picks per node from the tailnet: a node serving Tailscale SSH advertises SSH host keys. `hx ssh <node> -- <command>` does the same. A terminal, port forwards, `hx cp` and `hx sync` still need Tailscale SSH.

- Node owner only, like `secrets`: a fresh whois per call, tagged nodes and `allowedLogins` refused. No SSH key is involved. Use it through `hx run`; the generic form `hx @node exec run` refuses (exit 2) and points there, since only `hx run` decodes the output and returns the command's exit status.
- It runs as the host's own account, which is root when the host service runs as root: that account's shell runs the command with `-c` in its home directory, as an SSH login would. `-l`, `--root` and your configured login can't pick another account. `run` names the account on stderr when it differs from your login; group `--json` and the MCP `run` tool report it as `user`.
- Every call is written to syslog as `hx-exec` (start, with caller and command; end, with status and duration) and to the [audit](#audit) log before the command starts. When that record can't be written, nothing runs.
- No terminal and no stdin: the command reads end of file. `run` refuses (exit 2) when stdin is a non-empty file or a pipe with data, rather than drop it; copy the input there with `hx cp` instead.
- `settings.exec.maxSeconds` (default 3600) caps how long a command runs. At the limit, or when the caller disconnects, its whole process group gets TERM, then KILL 5 seconds later.
- It is off until enabled on that machine: `hx plugin enable exec`, then restart hx host.
