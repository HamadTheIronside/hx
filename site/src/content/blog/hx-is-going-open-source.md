---
title: hx is going open source
description: Why I built a command line for my homelab, why its core stays small, and what 0.2.0 adds.
date: 2026-12-14
---

hx started as a fix for my own machines. I have one Proxmox box, pve01, with two VMs on it. nix01 is a NixOS machine that runs every service I host, and dev-build01 is where I do development and run my agents. Next to them are a desktop PC with a GPU and a Mac. They are all on one Tailscale network.

## The problem

Most of my questions about these machines are small: which disk is filling up, whether a backup timer ran, what a container logged a minute ago, whether the GPU machine came back after a reboot.

SSH answers all of them, if I remember which machine to log in to and what to type there. I usually didn't. I had shell aliases, a few scripts on each host, and a web dashboard on nix01 whose API kept growing. Every new question meant another script on one machine or another route on the dashboard. I didn't want to run a Kubernetes cluster to find out which machine is low on disk.

## The first version

On December 10 I moved the dashboard API onto an [oRPC](https://orpc.unnoq.com/) contract, so every route had a typed schema and an OpenAPI document. With that document, a command line could call any route without knowing about it in advance. That was the first hx. The name was short for Hamad's eXecutor, and I kept the two letters.

The dashboard only ran on nix01, so the next day I wrote a light host that any machine can run. It listens on the machine's Tailscale address, on port 7710, and serves a few commands. The first one was disk usage. The client lists the nodes on the tailnet, asks each host what it offers, and calls it:

```sh
hx @nas disk usage
```

When a host gets a new command, the client sees it after the host restarts. Nobody rebuilds the client.

Tailscale supplies identity. For each connection, the host asks the local Tailscale daemon who owns the peer. It accepts devices signed in as the node's own user and refuses everyone else. hx has no accounts, tokens or passwords of its own.

## Keeping the core small

hx grew fast after that. About 400 commits touched it in my homelab repository between December 10 and 14. Most of them were for my setup: media library commands, backup runs, Cloudflare DNS and a weekly briefing. Nobody else needs that code, and some of it knows things about my network that I don't want in a public repository.

Before I published anything, I set one rule. Anything a host does to a machine is a plugin or a module. The core keeps four jobs:

- discovery
- dispatch
- the host runtime
- the identity gate

Official plugins are compiled into the hx binary. A host with no config serves the read-only ones. A plugin that changes a machine or touches secrets stays off until you name it. Modules are your own TypeScript files, typed with [`@hx-exec/sdk`](https://github.com/HamadTheIronside/hx/tree/main/packages/sdk) and loaded from paths in the host config.

I tested the rule on my own code first. I extracted disk usage as the SDK's reference module. I made the host load trusted local modules from explicit config. Then I moved my weekly briefing out of the core and into a private module. My homelab now runs the same public core as everyone else, plus modules that stay in my private repository. When the SDK can't express something I need, I treat that as a gap in the SDK and fix it there.

## Why MIT

The first license was complicated. The core was AGPL-3.0 and the SDK was Apache-2.0. An extra permission let proprietary modules load into the AGPL host. I wrote that exception and replaced all of it the same day. Three licenses and an exception is too much to ask of someone who wants to write a forty-line module for their NAS.

hx is MIT now: the client, the host, the plugins, the SDK and the docs. Your modules are yours, on any terms you like. Contributions are MIT too, with a [DCO](https://developercertificate.org/) sign-off.

## Signed updates

hx runs on every machine and can restart services. Whoever controls its updates controls those machines. So updates fail closed.

`hx update` installs a release only after it verifies the keyring chain, the signed channel manifest, the signed build attestation and the digest of the binary. It runs the new binary before and after the swap, and it puts the old one back if either check fails.

The channel is this repository's GitHub Releases, so there is no update server to run. CI builds the binaries, but it never holds a signing key. I sign each release offline, and the workflow publishes the signed files after the client's own verification accepts them. Manifests expire after 90 days, so an attacker can't replay an old channel. Automatic updates are opt-in. The [update channel design](https://github.com/HamadTheIronside/hx/blob/main/docs/update-channel.md) has the details.

## What 0.2.0 adds

0.1.0 had the client, the host and one plugin, `disk`. 0.2.0 adds these:

- Twelve more plugins, for thirteen in total. `specs`, `gpu`, `health` and `logs` are read-only. `power`, `wake`, `gap`, `svc`, `docker`, `jobs`, `secrets` and `audit` are off until you enable them. The plugins that change things act only on the units, containers, timers and machines that you list.
- `hx host install` runs the host at boot as a systemd unit.
- `allowedLogins` lets another login or a tag call your host, with a read or write ceiling.
- `hx plugin enable` and `hx plugin disable` edit the host config for you. `hx plugin show` describes a plugin from the binary itself.
- Short forms such as `hx @nas logs nginx -f`, one health verdict for the fleet with `hx health`, and `hx @all specs --diff` to see what hardware changed.
- `hx mcp --read-only` and per-plugin filters, so you decide which tools an agent gets.
- Signed self-updates. On 0.1.0, run the installer once more. After that, `hx update` does it.
- `@hx-exec/sdk` on npm.

The [0.2.0 post](/hx/blog/hx-0-2-0/) lists everything.

## Limits

hx is pre-1.0, and the module API may still change. These are the other limits I know about:

- Hosting runs on Linux only. The client runs on Linux x64, Linux arm64 and macOS on Apple silicon. There is no Windows build.
- You need Tailscale. hx has no identity system of its own.
- Identity belongs to the device, not to the program. Any program on one of your signed-in devices can call your hosts.
- Plugins and modules run inside the host with its privileges. There is no sandbox.
- `logs` redacts credentials by pattern matching, and it can miss a secret.
- One release key signs both the manifest and the attestation, so that key alone could ship a build. There is no second root key. If I lose it, a fix needs a new build and a manual install on every device.
- I issue the build attestation myself with the release key. It ties the binary to a commit, but the build isn't reproducible.
- The binaries aren't code-signed. On macOS, a binary downloaded in a browser may need `xattr -d com.apple.quarantine hx`.
- I'm the only maintainer. Issues are welcome, with no response SLA, and I prefer pull requests to feature requests.

The [security page](/hx/security/) has the full trust model.

## Try it

```sh
curl -fsSL https://github.com/HamadTheIronside/hx/releases/latest/download/install.sh | sh
```

Run `hx host` on each machine, then `hx nodes` to see them. The [quickstart](/hx/docs/quickstart/) covers setup. The [feed](/hx/blog/rss.xml) gets the next post.
