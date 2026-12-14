![hx: one command line for every node on your tailnet](assets/poster.svg)

[![License: MIT](https://img.shields.io/github/license/HamadTheIronside/hx?labelColor=0d1117&color=3fb950)](LICENSE)
[![Release](https://img.shields.io/github/v/release/HamadTheIronside/hx?include_prereleases&sort=semver&labelColor=0d1117&color=3fb950)](#install)
[![CI](https://img.shields.io/github/actions/workflow/status/HamadTheIronside/hx/ci.yml?branch=main&label=CI&labelColor=0d1117)](https://github.com/HamadTheIronside/hx/actions/workflows/ci.yml)
[![Platform: Linux and macOS](https://img.shields.io/badge/platform-linux%20x64%20%7C%20linux%20arm64%20%7C%20macOS%20arm64-3fb950?labelColor=0d1117&color=3fb950)](#install)
[![Runtime: Bun](https://img.shields.io/badge/runtime-Bun-3fb950?labelColor=0d1117&color=3fb950&logo=bun&logoColor=white)](https://bun.sh)
[![Network: Tailscale](https://img.shields.io/badge/network-Tailscale-3fb950?labelColor=0d1117&color=3fb950&logo=tailscale&logoColor=white)](https://tailscale.com)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-3fb950?labelColor=0d1117&color=3fb950)](CONTRIBUTING.md)
[![DCO sign-off required](https://img.shields.io/badge/DCO-sign--off-3fb950?labelColor=0d1117&color=3fb950)](https://developercertificate.org/)

When your fleet outgrows SSH aliases and hope, Kubernetes can feel like a lot just to find out which machine is running out of disk. With hx, each machine runs a small host that advertises typed commands, and one CLI discovers and calls them over Tailscale.

## Install

```sh
curl -fsSL https://github.com/HamadTheIronside/hx/releases/latest/download/install.sh | sh
```

This puts `hx` in `~/.local/bin` for Linux x64, Linux arm64 or macOS arm64, after checking it against the release's `checksums.txt`. It never uses sudo. Pin a version with `HX_VERSION=0.1.0`, or pick another directory with `HX_INSTALL_DIR`. Prefer to check first? Download a binary and `checksums.txt` from the [latest release](https://github.com/HamadTheIronside/hx/releases/latest), run `sha256sum -c checksums.txt --ignore-missing`, and verify where it was built with `gh attestation verify hx-linux-x64 --repo HamadTheIronside/hx`.

Then, on each machine signed in to Tailscale as you: `hx host` to serve it, `hx nodes` to see the others. See the [quickstart](https://hamadtheironside.github.io/hx/docs/quickstart/). To build from source, see [releasing](docs/releasing.md).

## Example

```console
$ hx nodes
NODE           ADDRESS     STATUS      VERSION             MODULES
laptop (this)  100.64.0.1  no hx host  -                   -
nas            100.64.0.2  ok          0.1.0               disk

$ hx @nas
MODULE  ACTION  NODES  SUMMARY
disk    usage   nas    Filesystems, pools and physical disks of this machine

$ hx @nas disk usage
```

## Plugins

Official plugins add commands to a host; with no config, a host serves the read-only ones. `disk` ships in every binary; more are planned. You can also write your own module in TypeScript with [`@hx-exec/sdk`](packages/sdk/). Plugins and modules are not sandboxed. See the [plugin catalog](https://hamadtheironside.github.io/hx/plugins/).

## Links

- [Website](https://hamadtheironside.github.io/hx/) and [docs](https://hamadtheironside.github.io/hx/docs/)
- [Quickstart](https://hamadtheironside.github.io/hx/docs/quickstart/) and [writing a module](https://hamadtheironside.github.io/hx/docs/writing-a-module/)
- [Trust model](https://hamadtheironside.github.io/hx/security/) and [reporting security issues](SECURITY.md)
- [Contributing](CONTRIBUTING.md): issues welcome, no SLA

## License

[MIT](LICENSE). Your modules are yours, on any terms.
