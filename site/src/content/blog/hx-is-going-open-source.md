---
title: hx is going open source
description: A devlog on where hx stands. The core has been split out, the public host and plugins are in progress, and nothing is installable yet.
date: 2026-12-14
draft: true
---

hx is one command line for every node on your tailnet. Each machine runs a small host that advertises typed commands, and one CLI discovers and calls them over Tailscale. I run it on my own machines, and I'm opening it up under the MIT license.

This is not a release. There is no installer, package or version to download, and I'm not giving a date for one.

## What hx is

Some questions are small, like which machine is running out of disk. SSH answers them if you remember where to log in and what to type. With hx, a node says what it can do, and the client reads that list from the node. A new command shows up without rebuilding the client.

Tailscale supplies identity. A host accepts devices signed in as the node's own user and refuses everyone else. The [security page](/hx/security/) also covers what that does not protect against.

## Thin core, plugins for the rest

The rule I'm building to is that **anything that touches the machine is a plugin**. The core keeps four jobs:

- discovery
- dispatch
- the host runtime
- the identity gate

Official plugins are compiled into hx, so there is nothing extra to download. A plugin that changes a machine or handles secrets always has to be switched on by name. Your own commands are modules: local TypeScript files typed by `@hx/sdk`.

## Where it stands

**Done:** the core has been split from the code that is specific to my own machines.

**Public today:** the [documentation](/hx/docs/), this website, the license and the [`@hx/sdk` source](https://github.com/HamadTheIronside/hx/tree/main/packages/sdk). The SDK is not on a package registry.

**In progress:** the public host and its plugins. `disk` is the first plugin, and it exists only in an unpublished build. The rest of the [catalog](/hx/plugins/) is planned.

**Not published yet:** the core source, the client, the host and an installer. Until the host is public, you can't audit how it behaves from the repository.

## License

hx is MIT licensed: the CLI, the host, `@hx/sdk` and the documentation. Your modules are yours, and you can keep them private.

## What comes next

In no promised order:

- publish the core source
- ship a checksum-verified installer with a pinned Bun
- support hosting from a public build
- stabilise the module API

To follow along, watch the [repository](https://github.com/HamadTheIronside/hx) or subscribe to the [feed](/hx/blog/rss.xml).
