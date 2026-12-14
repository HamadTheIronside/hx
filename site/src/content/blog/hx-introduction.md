---
title: hx introduction
description: Why I built a command line for my homelab, why its core stays small, and what it does.
date: 2026-12-14
---

hx started as a fix for my own machines. I have one Proxmox box, pve01, with two VMs on it. nix01 is a NixOS machine that runs every service I host, and dev-build01 is where I do development and run my agents. Next to them are a desktop PC with a GPU and a Mac. They are all on one Tailscale network.

## The problem

Most of my questions about these machines are small: which disk is filling up, whether a backup timer ran, what a container logged a minute ago, whether the GPU machine came back after a reboot.

SSH answers all of them, if I remember which machine to log in to and what to type there. I usually didn't. I had shell aliases, a few scripts on each host, and a web dashboard on nix01 whose API kept growing. Every new question meant another script on one machine or another route on the dashboard. I didn't want to run a Kubernetes cluster to find out which machine is low on disk.

## How it works

I moved the dashboard API onto an [oRPC](https://orpc.unnoq.com/) contract, so every route had a typed schema and an OpenAPI document. With that document, a command line could call any route without knowing about it in advance. The name hx was short for Hamad's eXecutor, and I kept the two letters.

The dashboard only ran on nix01, so I wrote a light host that any machine can run. It listens on the machine's Tailscale address, on port 7710, and serves a few commands. The client lists the nodes on the tailnet, asks each host what it offers, and calls it:

```sh
hx @nas disk usage
```

When a host gets a new command, the client sees it after the host restarts. Nobody rebuilds the client.

Tailscale supplies identity. For each connection, the host asks the local Tailscale daemon who owns the peer. It accepts devices signed in as the node's own user and refuses everyone else. hx has no accounts, tokens or passwords of its own.

## Keeping the core small

Most of the hx code in my homelab repository was for my setup: media library commands, backup runs, Cloudflare DNS and a weekly briefing. Nobody else needs that code, and some of it knows things about my network that I don't want in a public repository.

Before I published anything, I set one rule. Anything a host does to a machine is a plugin or a module. The core keeps four jobs:

- discovery
- dispatch
- the host runtime
- the identity gate

Official plugins are compiled into the hx binary. A host with no config serves the read-only ones. A plugin that changes a machine or touches secrets stays off until you name it. Modules are your own TypeScript files, typed with [`@hx-exec/sdk`](https://github.com/HamadTheIronside/hx/tree/main/packages/sdk) and loaded from paths in the host config.

I tested the rule on my own code first. Disk usage is the SDK's reference module, and my weekly briefing is a private module. My homelab runs the same public core as everyone else, plus modules that stay in my private repository. When the SDK can't express something I need, I treat that as a gap in the SDK and fix it there.

## Signed updates

hx runs on every machine and can restart services. Whoever controls its updates controls those machines. So updates fail closed.

`hx update` installs a release only after it verifies the keyring chain, the signed channel manifest, the signed build attestation and the digest of the binary. It runs the new binary before and after the swap, and it puts the old one back if either check fails.

The channel is this repository's GitHub Releases, so there is no update server to run. CI builds the binaries, but it never holds a signing key. I sign each release offline, and the workflow publishes the signed files after the client's own verification accepts them. Manifests expire after 90 days, so an attacker can't replay an old channel. Automatic updates are opt-in. The [update channel design](https://github.com/HamadTheIronside/hx/blob/main/docs/update-channel.md) has the details.

## What it does

- Thirteen official plugins. `disk`, `specs`, `gpu`, `health` and `logs` are read-only. `power`, `wake`, `gap`, `svc`, `docker`, `jobs`, `secrets` and `audit` are off until you enable them. The plugins that change things act only on the units, containers, timers and machines that you list.
- `hx host install` runs the host at boot as a systemd unit.
- `allowedLogins` lets another login or a tag call your host, with a read or write ceiling.
- `hx plugin enable` and `hx plugin disable` edit the host config for you. `hx plugin show` describes a plugin from the binary itself.
- Short forms such as `hx @nas logs nginx -f`, one health verdict for the fleet with `hx health`, and `hx @all specs --diff` to see what hardware changed.
- `hx mcp` serves your hosts' commands to agents. `--read-only` and per-plugin filters decide which tools an agent gets.
- Signed self-updates with `hx update`.
- `@hx-exec/sdk` on npm for your own modules.

The [plugin catalog](/hx/plugins/) has each plugin, and the [security page](/hx/security/) has the trust model.

## Try it

```sh
curl -fsSL https://github.com/HamadTheIronside/hx/releases/latest/download/install.sh | sh
```

Run `hx host` on each machine, then `hx nodes` to see them. The [quickstart](/hx/docs/quickstart/) covers setup. The [feed](/hx/blog/rss.xml) gets the next post.
