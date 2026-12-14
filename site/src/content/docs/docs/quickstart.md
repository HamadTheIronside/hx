---
title: Quickstart
description: What the public client does against a host.
---

**Pre-release.** hx can't be installed from this repository yet. This page shows how the public client behaves, so you know what to expect when it is published.

## What you need

- Two machines, here `pc` and `nas`, signed in to Tailscale as the same user. Neither can be a tagged node.
- On `pc`, the `tailscale` command, Bun 1.4.4 and the public client, a single Bun bundle. The examples call it `hx`.
- On `nas`, a running hx host. Hosting needs the full build, which is not published yet. The public client can't host.

A host listens on port 7710 of its Tailscale address. Your tailnet policy must allow `pc` to reach it.

## 1. Find your hosts

```console
$ hx nodes
[{"node":"nas","status":"ok"},{"node":"pc","status":"no-host"}]
```

`ok` means hx can talk to the node's host. Other values are `no-host`, `offline` and `error`.

## 2. See what a node offers

```sh
hx @nas
```

This prints each command's module, action, summary and flags. `hx @nas disk` narrows the list to one module.

## 3. Call a command

```sh
hx @nas disk usage
hx @nas disk usage --all
```

`disk.usage` is the built-in reference module. It returns mounted filesystems, pools and, where the host can read them, physical disks. Output is always JSON, so you can pipe it to other tools.

## What the public client won't do

It calls read-only JSON `GET` commands on one node at a time. It refuses writes, streaming commands and commands that require confirmation. It has no `@all`, offline command help or MCP server.

## If a node doesn't answer

- Check that both machines are signed in as the same user. A host answers `403` to other users and tagged devices.
- A tagged host has no owner and accepts nobody.
- If you changed the port with `HX_PORT` on the host, set the same value on the client.

Next, read [Concepts](/hx/docs/concepts/) or [write a module](/hx/docs/writing-a-module/).
