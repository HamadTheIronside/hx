---
title: Concepts
description: Nodes, hosts, plugins, modules, discovery and trust.
---

## Nodes, hosts and modules

A node is a machine on your tailnet. A node running an hx host serves modules, and each module groups typed commands. `hx @nas disk usage` asks the host on `nas` to run the `usage` command of its `disk` module.

## Core, plugins and your modules

The host core does discovery, dispatch, the identity check and running the server. Anything that touches the machine is loaded on top of it:

- A **plugin** is an official module compiled into hx. The host config names the ones to serve. v0.1.0 has `disk`; 0.2.0, not released yet, has [thirteen](/hx/docs/plugin-reference/).
- A **module** is your own TypeScript file, loaded from a local path.

A host with no config serves the read-only plugins. See the [plugin catalog](/hx/plugins/).

## Discovery

A host describes itself at `/.well-known/hx` and publishes its commands as an OpenAPI document. It serves both on port 7710 by default. The description lists each module and where it came from, and each plugin with its version and whether it is enabled. The client fetches and caches this, so it needs no built-in knowledge of your modules.

## Identity and trust

The host asks the local Tailscale daemon who owns each connection. It accepts the user the node is signed in as, and refuses other users and tagged devices unless the host config admits them with [`allowedLogins`](/hx/docs/configuration/#allowedlogins) (0.2.0). Clients send no credentials. It also refuses requests that only a browser would send, so a web page you visit can't call your hosts.

Anyone who can run programs on one of your signed-in devices can call your hosts. Treat that access as privileged.

## Modules are code

Modules and plugins run inside the host with the host's privileges. The host loads only the local files and the plugin names in its config.

## Changing state

Commands declare whether they are read-only. For one that isn't, the client asks before calling it, or takes `--yes`. That prompt records intent and is not access control.

## Commands and shells

A host command runs only what its handler does. `hx ssh`, `run`, `cp` and `sync` are separate: they use Tailscale SSH and don't need an hx host on the other end.
