---
name: hx-setup
description: Set up hx end to end on a user's machines - install the CLI, join Tailscale, run an hx host at boot, enable plugins with risk confirmation, write a module with @hx-exec/sdk, verify the fleet and troubleshoot. Use when someone asks to install, configure, extend or debug hx.
---

# Set up hx

hx is one CLI for every node on a tailnet: each machine runs a host that serves typed commands, and `hx` discovers and calls them over Tailscale. Docs: <https://hamadtheironside.github.io/hx/docs/>.

## Rules

- Show the user each `sudo` command and each change to a host config before running it.
- Never pass `--yes` for a `mutating` or `sensitive` plugin, or a command that changes state, without the user's explicit OK for that exact change.
- Never put a secret in an argument, a file you show, or the chat.
- If a flag here is rejected, trust `hx help <command>` over this file.

## 1. Install

On every machine:

```sh
curl -fsSL https://github.com/HamadTheIronside/hx/releases/latest/download/install.sh | sh
hx version
```

The installer puts `hx` in `~/.local/bin` (Linux x64, Linux arm64, macOS arm64) after checking `checksums.txt`, and never uses sudo. `HX_VERSION=X.Y.Z` pins a version, `HX_INSTALL_DIR` picks the directory.

## 2. Join the tailnet

```sh
hx init --dry-run                        # print the steps; nothing changes
hx init --name nas --plugins read-only   # install Tailscale, name the device, sign in, set host plugins
hx auth                                  # who this device is signed in as
```

`init` uses sudo and opens a browser to sign in. Every machine must be signed in as the same user and must not be a tagged node. The tailnet policy must let clients reach port 7710 on hosts.

## 3. Run a host (Linux)

```sh
hx host --check-config      # what the host would serve
hx host                     # serve in the foreground; Ctrl-C to stop
```

With no config it serves the read-only plugins. To run it at boot with systemd:

```sh
sudo install -m 755 ~/.local/bin/hx /usr/local/bin/hx
sudo hx host install --dry-run    # print the unit and the commands
sudo hx host install
hx host status                    # exit 0 when enabled and active
```

The service reads `/etc/hx/host.json`; a normal user's `hx host` reads `~/.config/hx/host.json`. Edit the one that is running: use `sudo` for the service. Restart after any config change: `sudo systemctl restart hx-host`.

## 4. Enable plugins

```sh
hx plugin list              # name, state and RISK of every official plugin
```

- **read-only**: safe to enable: `hx plugin enable <name>`.
- **mutating** (changes the machine): run `hx plugin enable <name>` without `--yes` first. It prints every command the plugin adds and stops. Show that to the user, explain what it can change, and only after they agree run `hx plugin enable <name> --yes`.
- **sensitive**: `audit` is enabled like a mutating plugin. `secrets` has no defaults: the user adds it and its settings to the host config by hand.

Most plugins act only on what the config allows. Without these settings, every request is refused:

```json
{
  "schemaVersion": 2,
  "plugins": ["disk", "health", "logs", "svc"],
  "settings": {
    "logs": { "units": ["nginx"] },
    "svc": { "units": ["nginx"] }
  }
}
```

Settings for every plugin: <https://hamadtheironside.github.io/hx/docs/configuration/#plugin-settings>. After editing, check the file, then restart the host:

```sh
sudo hx host --config /etc/hx/host.json --check-config
sudo systemctl restart hx-host
```

`allowedLogins` admits other logins or tags with a `read` or `write` ceiling. Add it only on the user's request.

## 5. Write a module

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

List it in the host config, relative to the config file, then check and restart:

```json
{ "schemaVersion": 2, "plugins": ["disk", "health"], "modules": ["./uptime.ts"] }
```

```sh
hx host --config ./host.json --check-config
```

Then call it from another device: `hx @nas uptime show`.

- Module names use lowercase letters and digits and must not shadow a built-in command (`hx help` lists them).
- Validate inputs in the handler: the host does not check them against the schemas.
- A command that changes state uses `method: "POST"`, `hx: { readOnly: false, scope: "actions" }` and a `body` schema. The client asks before calling it.
- Modules run with the host's privileges and are not sandboxed. Load only code the user trusts.
- Reference and a write example: <https://hamadtheironside.github.io/hx/docs/writing-a-module/>.

## 6. Verify

```sh
hx nodes                    # each host should say "ok"
hx @nas                     # what that node serves
hx @nas plugin list         # its plugins, versions and state
hx health                   # one fleet verdict: exit 0 ok, 1 warn, 2 fail
hx @nas disk
```

For an AI agent: `hx mcp --read-only` serves read-only tools over MCP stdio.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `no hx host` in `hx nodes` | Start it (`hx host` or `sudo systemctl start hx-host`); check `hx host status` and `journalctl -u hx-host`. |
| `403` | The caller is another user or a tagged device. Sign in as the host's user, or add it to `allowedLogins`. |
| `421` | Address the host by its Tailscale IP, node name or MagicDNS name. |
| Timeout | The tailnet policy blocks port 7710, or `HX_PORT` differs between host and client. |
| `plugin "X" is not enabled on this host` | Enable it in the config the running host reads, then restart the host. |
| A change has no effect | The host was not restarted, or you edited `~/.config/hx/host.json` while the service reads `/etc/hx/host.json`. |
| `Host config ...` error, exit 2 | Fix what it names: unknown key, unknown plugin, or settings for a plugin not listed. |
| `logs` refuses a unit | Add the unit to `settings.logs.units`; the service user needs `sudo usermod -aG systemd-journal hx`. |
| `svc` or `power` fails under the service | Needs a polkit rule, or `sudo hx host install --user root`. |
| Updates | `hx update --status` shows the channel; `hx update` installs the newest signed release. |
