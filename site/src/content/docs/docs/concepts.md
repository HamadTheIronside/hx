---
title: Concepts
description: Nodes, hosts, plugins, discovery and trust.
---

## Nodes, hosts and plugins

A node is a machine on your tailnet. A node running an hx host serves plugins, and each plugin groups typed commands. `hx @nas disk usage` asks the host on `nas` to run the `usage` command of its `disk` plugin.

## Core and plugins

The host core does discovery, dispatch, the identity check and running the server. Anything that touches the machine is loaded on top of it:

- An **official plugin** is compiled into hx. The host config names the ones to serve in `plugins`; see the [plugin reference](/hx/docs/plugin-reference/).
- **Your own plugin** is a TypeScript file loaded from a local path, which the config lists in `modules`. That key, and the SDK's `defineModule`, keep the older word.

A host with no config serves the read-only plugins. See the [plugin catalog](/hx/plugins/).

## Discovery

A host describes itself at `/.well-known/hx` and publishes its commands as an OpenAPI document. It serves both on port 7710 by default. The description lists each served plugin and where it came from, and each official plugin with its version and whether it is enabled. The client fetches and caches this, so it needs no built-in knowledge of your plugins.

## Identity and trust

The host asks the local Tailscale daemon who owns each connection. It accepts the user the node is signed in as, and refuses other users and tagged devices unless the host config admits them with [`allowedLogins`](/hx/docs/configuration/#allowedlogins). Clients send no credentials. It also refuses requests that only a browser would send, so a web page you visit can't call your hosts.

Anyone who can run programs on one of your signed-in devices can call your hosts. Treat that access as privileged. On the host machine itself, accounts other than the host's own and root get read access only.

Headscale works the same way. See [Network and identity](/hx/docs/network/) for everything hx uses from Tailscale, and for what leaving it would take.

## Plugins are code

Plugins, official and your own, run inside the host with the host's privileges. The host loads only the local files and the plugin names in its config.

## Changing state

Commands declare whether they are read-only. For one that isn't, the client asks before calling it, or takes `--yes`. That prompt records intent and is not access control.

## Commands and shells

A host command runs only what its handler does. `hx ssh`, `run`, `cp` and `sync` are separate: they use Tailscale SSH and don't need an hx host on the other end. On a node that can't serve Tailscale SSH (the macOS Tailscale app), `run` and one-command `ssh` go through its hx host's [`exec`](/hx/docs/plugin-reference/#exec) plugin instead.
