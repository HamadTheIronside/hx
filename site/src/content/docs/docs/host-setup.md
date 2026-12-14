---
title: Host setup
description: How an hx host runs, what it serves and how to check it.
---

:::caution[Pre-release]
The host is not published yet. This page describes how it behaves, so you can plan for it.
:::

## Before you start

- A Linux machine running `tailscaled`, signed in as the same user as your client. It can't be a tagged node.
- A tailnet policy that lets your client reach port 7710.

## Choose what it serves

| How you start it | Serves |
| --- | --- |
| `hx host` | The read-only preset: every plugin that only reads, today `disk`. |
| `hx host --config host.json` | Only the plugins and modules the file names. |

```json
{"plugins": ["disk"], "modules": ["./rootfs.ts"]}
```

Both keys are optional, but there must be at least one, and no others. `plugins` takes [official plugin](/hx/plugins/) names. `modules` takes local files, absolute or relative to the config. See [Writing a module](/hx/docs/writing-a-module/).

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

## Run it as a service

An example systemd unit. It assumes the hx bundle is at `/usr/local/bin/hx` and Bun is on the service's `PATH`.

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

Without a `User=` line this runs as root, and so does every module. Choose the user deliberately, and keep the config and module files writable only by someone you trust with that user's access.

## Check it from a client

```sh
hx nodes                 # the host's node should report "ok"
hx @nas                  # lists its commands
hx @nas plugin list      # installed and enabled plugins, with versions
```

Restart the host after editing a module or the config.

If a node doesn't report `ok`, see [the quickstart](/hx/docs/quickstart/#if-a-node-doesnt-answer). The [trust model](/hx/security/) explains each refusal.
