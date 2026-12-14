---
title: Host setup
description: How an hx host runs, what it serves and how to check it.
---

## Before you start

- A Linux machine running `tailscaled`, signed in as the same user as your client. It can't be a tagged node.
- A tailnet policy that lets your client reach port 7710.

## Choose what it serves

| How you start it | Serves |
| --- | --- |
| `hx host` | The read-only preset: `disk` in v0.1.0. 0.2.0 (not released yet) adds `specs`, `gpu`, `health` and `logs`, and reads a [default config file](/hx/docs/configuration/#where-the-host-config-lives) if there is one. |
| `hx host --config host.json` | Only the plugins and modules the file names. |

```json
{"plugins": ["disk"], "modules": ["./rootfs.ts"]}
```

`plugins` takes [official plugin](/hx/plugins/) names. `modules` takes local files, absolute or relative to the config. In v0.1.0 these are the only two keys, and at least one is needed. 0.2.0 adds `schemaVersion`, `settings` and `allowedLogins`: see [Configuration](/hx/docs/configuration/) and [Writing a module](/hx/docs/writing-a-module/).

## Check, then run

```console
$ hx host --check-config
Host config OK (read-only preset; plugins: disk; 0 local procedures)
$ hx host --config ./host.json --check-config
Host config OK (plugins: disk; 1 local procedures)
$ hx host --config ./host.json
```

`--check-config` loads your modules, so it runs their top-level code.

## What it does on start

1. Waits until Tailscale is running and has an IPv4 address, retrying with a growing delay of at most 30 seconds.
2. Listens on that address only, on port 7710 or the port in `HX_PORT`.
3. Follows the address: if it changes, the host moves its listener.

It logs a line for each request: method, path, status, duration and peer address.

## Limits

- Request bodies are limited to 32 KiB.
- A connection idle for 45 seconds is closed.
- The host has no operator, so it refuses a module marked `operatorOnly`.

## Run at boot

### With `hx host install` (0.2.0, not released yet)

On a systemd Linux, install the binary where root and the service can read it, then:

```sh
sudo install -m 755 packages/cli/dist/hx /usr/local/bin/hx
sudo hx host install --dry-run       # print the unit and the commands
sudo hx host install                 # or: --config /etc/hx/host.json
hx host status                       # exit 0 when enabled and active
sudo hx host uninstall [--purge]
```

- It writes `hx-host.service`, enables it at boot and starts it.
- It runs as a dedicated `hx` user when Tailscale's socket lets any local user ask who is calling, else as root. `--user <name>` chooses an existing user.
- As a dedicated user, the filesystem is read-only except `/var/lib/hx`, and install first proves that user can read the config and modules.
- It refuses to overwrite a unit of that name it did not write.
- `logs` needs journal access (`sudo usermod -aG systemd-journal hx`). `svc` changes and `power` need a polkit rule, or `--user root`.
- `uninstall` keeps `/var/lib/hx` and the user; `--purge` removes them.

Restart it after changing the config: `sudo systemctl restart hx-host`.

### By hand (v0.1.0)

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

Copy the installed binary to `/usr/local/bin/hx`, save this as `/etc/systemd/system/hx-host.service`, then run `sudo systemctl enable --now hx-host`. Without a `User=` line it runs as root, and so does every module. Choose the user deliberately, and keep the config and module files writable only by someone you trust with that user's access.

## Check it from a client

```sh
hx nodes                 # the host's node should report "ok"
hx @nas                  # lists its commands
hx @nas plugin list      # installed and enabled plugins, with versions
```

Restart the host after editing a module or the config.

If a node doesn't report `ok`, see [the quickstart](/hx/docs/quickstart/#if-a-node-doesnt-answer). The [trust model](/hx/security/) explains each refusal.
