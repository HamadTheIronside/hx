---
title: Host setup
description: How an hx host runs, what it listens on and how to check it.
---

:::caution[Pre-release]
The host is not published yet. This page describes how it behaves today, so you can plan for it.
:::

## Before you start

- A Linux machine running `tailscaled`, signed in as the same user as your client. It can't be a tagged node.
- A tailnet policy that lets your client reach port 7710.

## Check a config, then run

```console
$ hx host --config ./host.json --check-config
Host config OK (1 local procedures)
$ hx host --config ./host.json
```

`host.json` lists local module files. See [Writing a module](/hx/docs/writing-a-module/).

## What it does on start

1. Waits until Tailscale is running and has an IPv4 address, retrying with a growing delay of at most 30 seconds.
2. Listens on that address only, on port 7710 or the port in `HX_PORT`.
3. Follows the address: if it changes, the host moves its listener.

## Run it as a service

An example systemd unit. Adjust the paths.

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
hx nodes      # the host's node should report "ok"
hx @nas       # lists its commands
```

Restart the host after editing a module or the config.

If a node doesn't report `ok`, see [the quickstart](/hx/docs/quickstart/#if-a-node-doesnt-answer). The [trust model](/hx/security/) explains each refusal.
