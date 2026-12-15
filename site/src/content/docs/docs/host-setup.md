---
title: Host setup
description: How an hx host runs, what it serves and how to check it.
---

## Before you start

- A Linux machine or an Apple silicon Mac running Tailscale. By default, sign in as the same user as your client. For other logins or tagged nodes, configure [`allowedLogins`](/hx/docs/configuration/).
- A tailnet policy that lets your client reach port 7710.

## Choose what it serves

| How you start it | Serves |
| --- | --- |
| `hx host` | The [read-only plugins](/hx/plugins/), or a [default config file](/hx/docs/configuration/#where-the-host-config-lives) if there is one. |
| `hx host --config host.json` | Only the plugins the file names. |

```json
{"plugins": ["disk"], "modules": ["./rootfs.ts"]}
```

`plugins` takes [official plugin](/hx/plugins/) names. `modules` takes your own plugin files, absolute or relative to the config. `schemaVersion`, `settings`, `allowedLogins` and `operator` are in [Configuration](/hx/docs/configuration/).

## Check, then run

```console
$ hx host --check-config
Host config OK (read-only preset; plugins: disk; 0 local procedures)
$ hx host --config ./host.json --check-config
Host config OK (plugins: disk; 1 local procedures)
$ hx host --config ./host.json
```

`--check-config` loads your plugin files, so it runs their top-level code.

## On macOS

`hx host` runs on macOS too, and every official plugin runs there with the same actions. Each one uses the Mac's own tools: `diskutil` and `mount` for `disk`, `system_profiler`, `sysctl` and `ioreg` for `specs`, `gpu` and `health`, unified logging for `logs`, `pmset` for `power`, and your login's launchd agents for `svc` and `jobs`.

Some details have no unprivileged source on macOS, so the plugin says so instead of guessing:

- Temperatures, power draw, fans and per-process GPU use need root (`powermetrics`). They are not reported.
- `specs` has no PCI inventory.
- `health` has no clock sync or reboot-required check.
- `svc` and `jobs` see your login's launch agents, not system daemons.
- `power` can suspend with `pmset`. Reboot and poweroff go through System Events, so macOS asks you once to allow Automation for hx.
- `operator` must name the login the agent runs as.

The host asks the `tailscale` CLI who is calling: Homebrew's if it is installed, else the one inside the Tailscale app.

## What it does on start

1. Waits until Tailscale is running and has an IPv4 address, retrying with a growing delay of at most 30 seconds.
2. Listens on that address only, on port 7710 or the port in `HX_PORT`.
3. Follows the address: if it changes, the host moves its listener.

It logs a line for each request: method, path, status, duration and peer address.

## Limits

- Request bodies are limited to 32 KiB, and a connection idle for 45 seconds is closed. A procedure or route in your plugin may set its own `maxBodyBytes` and `timeoutSeconds` ([SDK reference](/hx/docs/sdk-reference/#procedure)).
- A plugin marked `operatorOnly` needs an [`operator`](/hx/docs/configuration/#operator) account in the config. Without one the host refuses it.

## Run at boot

### With `hx host install`

**Cross-platform rule.** Every hx feature must use the same flags, meanings,
output fields and exit codes on Linux and macOS. Native service managers stay
behind the CLI. Document any missing platform capability explicitly.

`hx host install --user <name>` runs the host as that account or fails before
making changes. `--auto-update` opts into hourly checks for signed updates.
Omitting it on reinstall leaves the existing schedule unchanged. `--dry-run`
previews the account, command, config and update plan without applying it.
`hx host status` exits 0 when enabled and active, otherwise 3. With `--json`,
an absent host returns `{"installed":false}`. An installed host reports
`installed`, `managed`, `user`, `exec`, `enabled`, `active` and `autoUpdate`.
The last field means the managed schedule is enabled and loaded, even while
the updater is idle. Uninstall removes the host and its schedule. `--purge`
also removes host-managed data and any account hx created.

**Account and session limits.** A macOS login agent cannot switch to another
account or run before login. The Tailscale app also needs that login session.
Sign in as the requested user and install without sudo. A Linux system service
starts at boot and needs root to install. Its account must be able to check
Tailscale callers. The host and updater read config for their respective
accounts. Automatic updates need write access to the install directory.

On a systemd Linux, install the binary where root and the service can read it, then:

```sh
sudo install -m 755 ~/.local/bin/hx /usr/local/bin/hx
sudo hx host install --dry-run       # preview the install
sudo hx host install                 # or: --config /etc/hx/host.json
hx host status                       # exit 0 when enabled and active
sudo hx host uninstall [--purge]
```

- It writes `hx-host.service`, enables it at boot and starts it.
- `sudo hx host install --auto-update` adds an hourly systemd timer. It runs as root and reads `/etc/hx/config.json`, even when the host uses a different account.
- It runs as a dedicated `hx` user when Tailscale's socket lets any local user ask who is calling, else as root. `--user <name>` chooses an existing user.
- As a dedicated user, the filesystem is read-only except `/var/lib/hx`, and install first proves that user can read the config and plugin files.
- It refuses to overwrite a unit of that name it did not write.
- `logs` needs journal access (`sudo usermod -aG systemd-journal hx`). `svc` changes and `power` need a polkit rule, or `--user root`.
- `uninstall` keeps `/var/lib/hx` and the user. `--purge` removes the state and only an account hx created.

Restart it after changing the config: `sudo systemctl restart hx-host`.

### On macOS

On a Mac, `hx host install` loads a launchd agent for your login. It needs no sudo:

```sh
hx host install --dry-run            # preview the install
hx host install                      # or: --config ~/.config/hx/host.json
hx host status                       # exit 0 when enabled and active
hx host uninstall [--purge]
```

- It writes `~/Library/LaunchAgents/hx-host.plist` and loads it as `gui/<uid>/hx-host`. The host starts at login, and launchd restarts it if it fails.
- It is an agent, not a root daemon: the Tailscale app runs in your login session, so a host started before login has no tailnet address.
- Without `--config` it reads `~/.config/hx/host.json` if there is one, else serves the read-only plugins.
- It logs to `~/Library/Logs/hx-host.log`. `uninstall` keeps the log; `--purge` removes it.
- `--user "$(id -un)"` confirms the current login. To run the host as someone else, sign in as that user and install it there.
- `hx host install --auto-update` adds a second agent, `hx-host-update`. Every hour while you’re logged in, it checks whether a [signed update](/hx/docs/updates/) is due. It uses your client config and needs permission to write to the install directory.
- `hx host status` shows the schedule. The updater logs to `~/Library/Logs/hx-host-update.log`. Uninstall removes both agents and keeps their logs unless you add `--purge`. A successful update restarts the host.
- It refuses to overwrite a plist of that name it did not write.

Restart it after changing the config: `launchctl kickstart -k gui/$(id -u)/hx-host`.

### By hand

```ini
[Unit]
Description=hx host
After=network-online.target tailscaled.service
Wants=tailscaled.service

[Service]
ExecStart=/usr/local/bin/hx host --config /etc/hx/host.json
Restart=on-failure
RestartSec=5
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
```

Copy the installed binary to `/usr/local/bin/hx`, save this as `/etc/systemd/system/hx-host.service`, then run `sudo systemctl enable --now hx-host`. Without a `User=` line it runs as root, and so does every plugin. Choose the user deliberately, and keep the config and plugin files writable only by someone you trust with that user's access.

## Check it from a client

```sh
hx nodes                 # the host's node should report "ok"
hx @nas                  # lists its commands
hx @nas plugin list      # installed and enabled plugins, with versions
```

Restart the host after editing a plugin or the config.

If a node doesn't report `ok`, see [the quickstart](/hx/docs/quickstart/#if-a-node-doesnt-answer). The [trust model](/hx/security/) explains each refusal.
