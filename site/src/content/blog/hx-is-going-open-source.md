---
title: hx is going open source
description: An earlier draft from before v0.1.0, when nothing was installable yet.
date: 2026-12-14
draft: true
---

> **Update:** this draft was written before v0.1.0. That release is now out, with its source and an installer, so "nothing is installable yet" below is out of date. See [install](/hx/install/) and the [0.2.0 draft](/hx/blog/hx-0-2-0-draft/).

hx is one command line for every node on your tailnet. Each machine runs a small host that advertises typed commands, and one CLI discovers and calls them over Tailscale. I run it on my own machines, and I'm opening it up under the MIT license.

This is not a release. There is no installer, package or version to download, and I'm not giving a date for one.

## What hx is

Some questions are small, like which machine is running out of disk. SSH answers them if you remember where to log in and what to type. With hx, a node says what it can do, and the client reads that list from the node. A new command shows up without rebuilding the client.

Tailscale supplies identity. A host accepts devices signed in as the node's own user and refuses everyone else. The [security page](/hx/security/) also covers what that does not protect against.

## Thin core, plugins for the rest

The rule I build to is that **anything a host does to the machine is a plugin or a module**. The host core keeps four jobs:

- discovery
- dispatch
- the host runtime
- the identity gate

Official plugins are compiled into hx, so there is nothing extra to download. A host with no config serves the read-only ones. A plugin that changes a machine or handles secrets has to be switched on by name. Your own commands are modules: local TypeScript files typed by `@hx-exec/sdk`.

## Where it stands

**Built:**

- A public client, split from the code that is specific to my own machines. It discovers commands, sends writes and streams, sets up devices, wraps Tailscale SSH and file sync, and serves MCP.
- A public host with the plugin catalog. `disk` is the first plugin, and `hx plugin list` shows which nodes have it on.
- A gate that accepts only your own devices and refuses browser cross-origin requests.

**Public today:** the [documentation](/hx/docs/), this website, the license and the [`@hx-exec/sdk` source](https://github.com/HamadTheIronside/hx/tree/main/packages/sdk). The SDK is not on a package registry.

**Not published yet:** the client and host source, and any build of them. Until the source is public, you can't audit how they behave from the repository.

**Planned:** more [plugins](/hx/plugins/), compiled binaries and an installer, and `hx plugin enable`.

## License

hx is MIT licensed: the CLI, the host, `@hx-exec/sdk` and the documentation. Your modules are yours, and you can keep them private.

## What comes next

In no promised order:

- publish the core source
- ship compiled binaries and a checksum-verified installer
- publish `@hx-exec/sdk` to npm
- stabilise the module API

To follow along, watch the [repository](https://github.com/HamadTheIronside/hx) or subscribe to the [feed](/hx/blog/rss.xml).
