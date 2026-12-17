---
title: Quickstart
description: From a host to your first command.
---

## What you need

- Two machines, here `pc` and `nas`, signed in to Tailscale as the same user. Neither can be a tagged node.
- The `tailscale` command and hx on both: `curl -fsSL https://github.com/HamadTheIronside/hx/releases/latest/download/install.sh | sh`.
- A tailnet policy that lets `pc` reach port 7710 on `nas`.

`hx init` installs Tailscale, names a device and signs it in. Add `--dry-run` to see the steps first.

## 1. Start a host

On `nas`, which runs Linux:

```sh
hx host
```

With no config, the host serves the [read-only plugins](/hx/plugins/). It listens on the node's Tailscale address only. See [Host setup](/hx/docs/host-setup/) for your own plugins and running it as a service.

## 2. Find your hosts

```console
$ hx nodes
NODE       ADDRESS     STATUS      VERSION             PLUGINS
pc (this)  100.64.0.1  no hx host  -                   -
nas        100.64.0.2  ok          X.Y.Z               disk
```

## 3. See what a node offers

```console
$ hx @nas
PLUGIN  ACTION  NODES  SUMMARY
disk    usage   nas    Filesystems, pools and physical disks of this machine
```

`hx @nas disk` narrows the list to one plugin, and `hx @nas disk usage --help` describes a command without calling it.

## 4. Call a command

```sh
hx @nas disk usage
hx @nas disk usage --all
hx @nas disk usage --json
```

`disk usage` returns mounted filesystems, pools and, where the host can read them, physical disks. Output is readable text. `--json` prints the host's response, for piping into other tools.

You can drop `@nas` when only one node serves the plugin. `@all` runs it on every node that does.

## 5. Changing state

A command that changes state asks before it runs. In a script, pass `--yes`, or it refuses. hx sends a write once. If the response is lost, it says the outcome is uncertain and doesn't retry.

## If a node doesn't answer

Run `hx health` for a verdict with a fix line for each problem. [Troubleshooting](/hx/docs/troubleshooting/) lists the common ones with the words hx prints:

- Tailscale not installed or not signed in.
- A node that shows `no hx host`: the host is not running, or your tailnet policy blocks port 7710.
- `403` or `421` from a host: another user, a tagged device, or a request that names the host by another name.
- `plugin "disk" is not enabled on this host`: the host's config doesn't name it.
- An unsupported platform.

## Next

Read [Concepts](/hx/docs/concepts/), [write a plugin](/hx/docs/writing-a-plugin/), or see the other [plugins](/hx/docs/plugin-reference/). Start from the [examples gallery](https://github.com/HamadTheIronside/hx/tree/main/packages/cli/examples) and [run the host at boot](/hx/docs/host-setup/#run-at-boot).
