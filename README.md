![hx: one command line for every node on your tailnet](assets/poster.svg)

[![License: MIT](https://img.shields.io/badge/license-MIT-3fb950?labelColor=0d1117)](LICENSE)
[![Release](https://img.shields.io/github/v/release/HamadTheIronside/hx?include_prereleases&sort=semver&labelColor=0d1117&color=3fb950)](#install)
[![CI](https://img.shields.io/github/actions/workflow/status/HamadTheIronside/hx/ci.yml?branch=main&label=CI&labelColor=0d1117)](https://github.com/HamadTheIronside/hx/actions/workflows/ci.yml)
[![Platform: Linux and macOS](https://img.shields.io/badge/platform-linux%20x64%20%7C%20linux%20arm64%20%7C%20macOS%20arm64-3fb950?labelColor=0d1117&color=3fb950)](#install)
[![Runtime: Bun](https://img.shields.io/badge/runtime-Bun-3fb950?labelColor=0d1117&color=3fb950&logo=bun&logoColor=white)](https://bun.sh)
[![Network: Tailscale](https://img.shields.io/badge/network-Tailscale-3fb950?labelColor=0d1117&color=3fb950&logo=tailscale&logoColor=white)](https://tailscale.com)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-3fb950?labelColor=0d1117&color=3fb950)](CONTRIBUTING.md)
[![DCO sign-off required](https://img.shields.io/badge/DCO-sign--off-3fb950?labelColor=0d1117&color=3fb950)](https://developercertificate.org/)

When your fleet outgrows SSH aliases and hope, Kubernetes can feel like a lot just to find out which machine is running out of disk. With hx, each machine runs a small host that advertises typed commands, and one CLI discovers and calls them over Tailscale.

![A terminal session: hx nodes, hx @nas plugin list, hx @nas disk usage, and hx @nas svc restart jellyfin asking before it changes anything](assets/demo.gif)

## Install

Linux x64, Linux arm64 and Apple silicon Macs can run the client, host and every official plugin.

```sh
curl -fsSL https://github.com/HamadTheIronside/hx/releases/latest/download/install.sh | sh
```

Or give this to your AI agent ([what it will follow](https://hamadtheironside.github.io/hx/agents/)):

```text
Set up hx on this machine. Read https://hamadtheironside.github.io/hx/agents.md and follow it. Ask me which other machines to include, and get my OK before you change anything.
```

Then, on each machine signed in to Tailscale as you: `hx host` to serve it, `hx nodes` to see the others. See the [quickstart](https://hamadtheironside.github.io/hx/docs/quickstart/).

## Example

```console
$ hx nodes
NODE           ADDRESS     STATUS      VERSION             PLUGINS
laptop (this)  100.64.0.1  no hx host  -                   -
nas            100.64.0.2  ok          X.Y.Z               disk

$ hx @nas
PLUGIN  ACTION  NODES  SUMMARY
disk    usage   nas    Filesystems, pools and physical disks of this machine

$ hx @nas disk usage
Physical disks  -
Absent disks    -
Warnings        -

Rows (2)
  DEVICE     FSTYPE  MOUNT          SIZE      USED     AVAIL   USE
  /dev/sda1  ext4    /           100 GiB  41.0 GiB  59.0 GiB  41 %
  /dev/sdb1  xfs     /srv/data  3.61 TiB  1.48 TiB  2.13 TiB  41 %

Grouped (2)
  DEVICE     FSTYPE  MOUNTS         SIZE      USED     AVAIL   USE
  /dev/sda1  ext4    /           100 GiB  41.0 GiB  59.0 GiB  41 %
  /dev/sdb1  xfs     /srv/data  3.61 TiB  1.48 TiB  2.13 TiB  41 %
```

A command that changes state asks first: `hx @nas svc restart jellyfin` prints `svc restart changes state on @nas. Continue? [y/N]`. In a script, pass `--yes`.

## Plugins

Official plugins are compiled into hx and add commands to a host. With no config, a host serves the read-only ones. The [plugin catalog](https://hamadtheironside.github.io/hx/plugins/) lists each one with its commands, risk and how to enable it.

You can also write your own plugin in TypeScript with [`@hx-exec/sdk`](packages/sdk/). The [examples gallery](packages/cli/examples/) has ready host configs, local plugins and MCP client entries. No plugin is sandboxed.

## Links

- [Website](https://hamadtheironside.github.io/hx/), [docs](https://hamadtheironside.github.io/hx/docs/) and [plugin catalog](https://hamadtheironside.github.io/hx/plugins/)
- [Quickstart](https://hamadtheironside.github.io/hx/docs/quickstart/), [configuration](https://hamadtheironside.github.io/hx/docs/configuration/) and [writing a plugin](https://hamadtheironside.github.io/hx/docs/writing-a-plugin/)
- [Troubleshooting](https://hamadtheironside.github.io/hx/docs/troubleshooting/), [updates](https://hamadtheironside.github.io/hx/docs/updates/) and the [update channel design](docs/update-channel.md)
- [Environment setup](https://hamadtheironside.github.io/hx/docs/environment/): your chezmoi dotfiles on a new machine with `hx init --environment`
- [Trust model](https://hamadtheironside.github.io/hx/security/) and [reporting security issues](SECURITY.md)
- [Contributing](CONTRIBUTING.md): issues welcome, no SLA. [Releasing](docs/releasing.md)

## License

[MIT](LICENSE). Your plugins are yours, on any terms.
