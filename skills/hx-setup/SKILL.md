---
name: hx-setup
description: Set up and use hx, one CLI for every node on a tailnet. Covers install, running hosts, enabling plugins, writing modules with @hx-exec/sdk, and daily use - finding nodes and commands, @node and @all calls, confirmed writes, health, logs, audit, gaps, secrets, MCP, updates and rollback - with guardrails for agents. Use when someone asks to install, configure, operate, extend or debug hx.
---

# hx: setup and daily use

Each machine runs an hx host that serves typed commands; `hx` discovers and calls them over Tailscale. Docs: <https://hamadtheironside.github.io/hx/docs/>. If a flag here is rejected, trust `hx help <command>` and `hx <module> <action> --help` over this file.

## Guardrails

- **Look before you act.** Find the node and command with `hx nodes`, `hx @<node>` and `--help` before calling anything.
- **Confirm every change.** A command that changes state asks on a terminal and refuses without `--yes` otherwise. Show the user the exact command and the nodes it hits, and add `--yes` only after they approve that change. Prefer one `@node` over `@all` for writes.
- **Confirm mutating and sensitive plugins** before enabling them (step 4), and every `sudo` command and host config edit.
- **Never bypass an allowlist.** When a plugin refuses (`403`, a unit, container, timer or target not allowed), report it. Do not widen `settings`, `allowedLogins` or the plugin list, and do not reach the same result with `hx run`, `hx ssh` or `systemctl`, unless the user asks for that exact change.
- **Secrets stay secret.** Never print, echo, log or store a secret value, and never put one in an argument, environment variable, file or chat. Let the user run `secrets set` themselves; the value is read from a hidden prompt or stdin. Never send secret commands to `@all`.
- **A lost write is not retried.** If hx says the outcome is uncertain, read the state (`status`, `list`) before deciding anything.

## Setup

### 1. Install

On every machine:

```sh
curl -fsSL https://github.com/HamadTheIronside/hx/releases/latest/download/install.sh | sh
hx version
```

It installs to `~/.local/bin` (Linux x64, Linux arm64, macOS arm64) after checking `checksums.txt`, without sudo. `HX_VERSION=X.Y.Z` pins a version, `HX_INSTALL_DIR` picks the directory.

### 2. Join the tailnet

```sh
hx init --dry-run                        # print the steps; nothing changes
hx init --name nas --plugins read-only   # install Tailscale, name the device, sign in, set host plugins
hx auth                                  # who this device is signed in as
```

`init` uses sudo and opens a browser to sign in. Every machine must be signed in as the same user and not be a tagged node, and the tailnet policy must let clients reach port 7710 on hosts.

### 3. Run a host (Linux)

```sh
hx host --check-config            # what it would serve
hx host                           # serve in the foreground
sudo install -m 755 ~/.local/bin/hx /usr/local/bin/hx
sudo hx host install --dry-run    # print the systemd unit and commands
sudo hx host install              # run at boot
hx host status                    # exit 0 when enabled and active
```

With no config a host serves the read-only plugins. The service reads `/etc/hx/host.json`; a user's `hx host` reads `~/.config/hx/host.json`. Edit the one that is running (`sudo` for the service), check it, and restart: `sudo systemctl restart hx-host`.

### 4. Enable plugins

```sh
hx plugin list              # name, state and RISK of every official plugin
```

- **read-only**: enable with `hx plugin enable <name>`.
- **mutating**: run `hx plugin enable <name>` without `--yes`. It prints every command the plugin adds and stops. Show that to the user; only after they agree, run `hx plugin enable <name> --yes`.
- **sensitive**: `audit` works like mutating. `secrets` has no defaults: the user adds it and its settings to the config by hand.

Plugins that change things act only on what `settings` allows, and refuse everything until it is filled in:

```json
{
  "schemaVersion": 2,
  "plugins": ["disk", "health", "logs", "svc"],
  "settings": { "logs": { "units": ["nginx"] }, "svc": { "units": ["nginx"] } }
}
```

```sh
sudo hx host --config /etc/hx/host.json --check-config
sudo systemctl restart hx-host
```

Every setting: <https://hamadtheironside.github.io/hx/docs/configuration/#plugin-settings>. `allowedLogins` admits other logins or tags with a `read` or `write` ceiling; add it only when the user asks.

### 5. Write a module

A module is a TypeScript file that exports `procedures`. The host supplies `@hx-exec/sdk`; install it only for types: `npm i -D @hx-exec/sdk`.

```ts
// uptime.ts
import { defineModule } from "@hx-exec/sdk";
import { uptime } from "node:os";

export const procedures = defineModule("uptime", [{
  action: "show",
  summary: "Seconds since this node booted",
  method: "GET",
  path: "/uptime",
  hx: { readOnly: true, scope: "read" },
  response: { type: "object", properties: { seconds: { type: "number" } } },
  handler: async () => ({ seconds: Math.round(uptime()) }),
}]);
```

Add `"modules": ["./uptime.ts"]` (relative to the config) to the host config, run `hx host --config ./host.json --check-config`, restart, then call `hx @nas uptime show`.

- Module names use lowercase letters and digits and must not shadow a built-in command (`hx help`).
- Validate inputs in the handler; the host does not check them against the schemas.
- A write uses `method: "POST"`, `hx: { readOnly: false, scope: "actions" }` and a `body` schema; the client asks before calling it. Use `fail(status, message, hint)` for errors the caller should see.
- Modules run with the host's privileges, unsandboxed. Load only code the user trusts. Reference: <https://hamadtheironside.github.io/hx/docs/writing-a-module/>.

## Daily use

### Find nodes and commands

```sh
hx nodes                    # every node: host status, version, modules
hx @nas                     # everything nas serves
hx @nas plugin list         # its plugins, versions and state
hx disk usage --help        # a command's flags, without calling it
```

Add `--json` to any command for machine-readable output, `--full` for all nested detail.

### Call: @node, no @, @all

```sh
hx @nas disk usage          # on nas
hx disk usage               # this device if it serves it, else the one node that does
hx @all disk usage          # every node serving it, in parallel
```

Without `@`, hx refuses when several nodes serve the command: name one.

### Read

```sh
hx health                           # fleet verdict: exit 0 ok, 1 warn, 2 fail
hx @nas health check                # one node's checks
hx @nas logs nginx -n 200 --since 1h
hx @nas logs nginx -f               # follow, up to five minutes
hx @all specs --diff                # hardware changed since the last --diff
hx @nas gpu devices
hx @nas svc list
hx @nas docker containers
hx @nas jobs list
```

`logs` reads only units in `settings.logs.units` and redacts credentials, by pattern, so it can miss some.

### Change

Each of these asks first. Show it to the user, then add `--yes` once approved.

```sh
hx @nas svc restart nginx
hx @nas docker action --id jellyfin --action restart
hx @nas jobs run --timer backup
hx @nas wake send --target desktop
hx @nas power plan --action suspend     # returns a token valid for 60 seconds
hx @nas power apply --token <token>
```

They work only on the units, containers, timers and targets the host's `settings` allow.

### Gaps

Notes about what hx is missing, kept on the host:

```sh
hx @nas gap add --title "need a zfs scrub command"
hx @nas gap list
hx @nas gap close --id <id>
```

### Audit and secrets

Both answer only the node's owner and never run on `@all`.

```sh
hx @nas audit --since 24h               # secret calls and refusals, newest first
hx @nas secrets list                    # names only, never values
hx @nas secrets check
hx @nas secrets expiry --within 30
```

To set or remove a secret, give the user the command and let them run it in their own terminal: `hx @nas secrets set --target app/db/password` prompts for the value, hidden. `hx @nas secrets rm --target app/db/password` asks first. Never pass a value through a command you run or can read.

### Shell and files

```sh
hx ssh nas
hx @nas run -- uptime
hx cp ./notes.txt @nas:/tmp/
hx sync --dry-run ./site @nas:/srv/site
```

These run as the user's login, outside any plugin allowlist. Use them only when no plugin command fits, never to get around a plugin's refusal, and confirm anything that changes state.

### MCP for agents

```sh
hx mcp --read-only                  # read-only tools only
hx mcp --plugin disk,health         # only these modules, plus nodes
```

```json
{ "mcpServers": { "hx": { "command": "hx", "args": ["mcp", "--read-only"] } } }
```

A write through MCP needs `confirm: true`; ask the user before sending it. Add `--allow-run` (remote shell) or `--allow-secrets-writes` only on the user's explicit request.

### Update and roll back

```sh
hx update --status          # channel, policy, last result
hx update --dry-run         # verify the newest signed release, install nothing
hx update                   # install it; restores the old build if the new one fails
hx update --rollback        # return to the build the last update replaced
```

Ask before installing. A host keeps running the old build until it restarts: `sudo systemctl restart hx-host`.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `no hx host` in `hx nodes` | Start it (`hx host`, or `sudo systemctl start hx-host`); check `hx host status` and `journalctl -u hx-host`. |
| `403` | Another user, a tagged device, an owner-only command, or a target outside the allowlist. Report it; change access only on request. |
| `421` | Address the host by its Tailscale IP, node name or MagicDNS name. |
| Timeout | The tailnet policy blocks port 7710, or `HX_PORT` differs between host and client. |
| `plugin "X" is not enabled on this host` | Enable it in the config the running host reads, then restart the host. |
| A change has no effect | The host was not restarted, or the edited file is not the one it reads. |
| `Host config ...` error, exit 2 | Fix what it names: unknown key or plugin, or settings for an unlisted plugin. |
| `logs` refuses a unit | It is not in `settings.logs.units`; the service user also needs the `systemd-journal` group. |
| `svc`, `jobs` or `power` change answers `403` | The host needs root or a polkit rule (`sudo hx host install --user root`). |
| `jobs run` answers `409` | The timer's service is busy or not `Type=oneshot`; check `hx @nas jobs status --timer <name>`. |
| Outcome uncertain | The write may have happened. Read the state before trying again. |
