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

With no config, the host serves the read-only plugins: `disk` in v0.1.0, and also `specs`, `gpu`, `health` and `logs` in 0.2.0, which is not released yet. It listens on the node's Tailscale address only. See [Host setup](/hx/docs/host-setup/) for your own modules and running it as a service.

## 2. Find your hosts

```console
$ hx nodes
NODE       ADDRESS     STATUS      VERSION             MODULES
pc (this)  100.64.0.1  no hx host  -                   -
nas        100.64.0.2  ok          0.1.0               disk
```

## 3. See what a node offers

```console
$ hx @nas
MODULE  ACTION  NODES  SUMMARY
disk    usage   nas    Filesystems, pools and physical disks of this machine
```

`hx @nas disk` narrows the list to one module, and `hx @nas disk usage --help` describes a command without calling it.

## 4. Call a command

```sh
hx @nas disk usage
hx @nas disk usage --all
hx @nas disk usage --json
```

`disk usage` returns mounted filesystems, pools and, where the host can read them, physical disks. Output is readable text. `--json` prints the host's response, for piping into other tools.

You can drop `@nas` when only one node serves the module. `@all` runs it on every node that does.

## 5. Changing state

A command that changes state asks before it runs. In a script, pass `--yes`, or it refuses. hx sends a write once. If the response is lost, it says the outcome is uncertain and doesn't retry.

## If a node doesn't answer

- Check that both machines are signed in as the same user. A host answers `403` to other users and tagged devices.
- A tagged host has no owner and accepts nobody.
- A `421` means the request named the host by something other than its Tailscale IP, node name or MagicDNS name.
- If you changed the port with `HX_PORT` on the host, set the same value on the client.
- `plugin "disk" is not enabled on this host` means the host's config doesn't name it.

## Next

Read [Concepts](/hx/docs/concepts/), [write a module](/hx/docs/writing-a-module/), or see the other [plugins](/hx/docs/plugin-reference/). With a 0.2.0 build, start from the [examples gallery](https://github.com/HamadTheIronside/hx/tree/main/packages/cli/examples) and [run the host at boot](/hx/docs/host-setup/#run-at-boot).
