![hx: one command line for every node on your tailnet](assets/poster.svg)

[![License: MIT](https://img.shields.io/github/license/HamadTheIronside/hx?labelColor=0d1117&color=3fb950)](LICENSE)
[![Release: pre-release](https://img.shields.io/badge/release-pre--release-3fb950?labelColor=0d1117&color=3fb950)](#install)
[![Platform: Linux and macOS](https://img.shields.io/badge/platform-linux%20%7C%20macOS-3fb950?labelColor=0d1117&color=3fb950)](#install)
[![Runtime: Bun](https://img.shields.io/badge/runtime-Bun-3fb950?labelColor=0d1117&color=3fb950&logo=bun&logoColor=white)](https://bun.sh)
[![Network: Tailscale](https://img.shields.io/badge/network-Tailscale-3fb950?labelColor=0d1117&color=3fb950&logo=tailscale&logoColor=white)](https://tailscale.com)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-3fb950?labelColor=0d1117&color=3fb950)](CONTRIBUTING.md)
[![DCO sign-off required](https://img.shields.io/badge/DCO-sign--off-3fb950?labelColor=0d1117&color=3fb950)](https://developercertificate.org/)

When your fleet outgrows SSH aliases and hope, Kubernetes can feel like a lot just to find out which machine is running out of disk. With hx, each machine runs a small host that advertises typed commands, and one CLI discovers and calls them over Tailscale.

## Install

**Coming: you can't install hx yet.** The client and host are built, but their source and builds aren't published. Watch this repository for the first release, or see [install status](https://hamadtheironside.github.io/hx/install/).

## Example

```console
$ hx nodes
NODE           ADDRESS     STATUS      VERSION             MODULES
laptop (this)  100.64.0.1  no hx host  -                   -
nas            100.64.0.2  ok          2026.12.14-abc1234  disk

$ hx @nas
MODULE  ACTION  NODES  SUMMARY
disk    usage   nas    Filesystems, pools and physical disks of this machine

$ hx @nas disk usage
```

## Plugins

Official plugins add commands to a host; with no config, a host serves the read-only ones. `disk` is built; more are planned. You can also write your own module in TypeScript with [`@hx/sdk`](packages/sdk/). Plugins and modules are not sandboxed. See the [plugin catalog](https://hamadtheironside.github.io/hx/plugins/).

## Links

- [Website](https://hamadtheironside.github.io/hx/) and [docs](https://hamadtheironside.github.io/hx/docs/)
- [Quickstart](https://hamadtheironside.github.io/hx/docs/quickstart/) and [writing a module](https://hamadtheironside.github.io/hx/docs/writing-a-module/)
- [Trust model](https://hamadtheironside.github.io/hx/security/) and [reporting security issues](SECURITY.md)
- [Contributing](CONTRIBUTING.md): issues welcome, no SLA

## License

[MIT](LICENSE). Your modules are yours, on any terms.
