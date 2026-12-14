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

Then, on each machine signed in to Tailscale as you: `hx host` to serve it, `hx nodes` to see the others. See the [quickstart](https://hamadtheironside.github.io/hx/docs/quickstart/).

## Release status

**[v0.1.0](https://github.com/HamadTheIronside/hx/releases/tag/v0.1.0) is the only release.** It is what the installer gives you, and it ships one plugin, `disk`.

`main` carries **0.2.0, which is not released yet**. There is no tag or binary for it. Its update signing keys exist and are built in; the signed update channel goes live with the v0.2.0 release, after which hx updates itself with `hx update`. Until then, everything marked *0.2.0* below exists only if you build it yourself (Bun 1.4.4):

```sh
git clone https://github.com/HamadTheIronside/hx && cd hx
bun install --frozen-lockfile && bun run build     # packages/cli/dist/hx
```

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

Official plugins are compiled into hx and add commands to a host. With no config, a host serves the read-only ones.

| Plugin | Commands | Risk | Available in | How to enable |
| --- | --- | --- | --- | --- |
| [`disk`](packages/cli/modules/disk/CHANGELOG.md) | `disk usage` | read-only | v0.1.0 | On by default |
| [`specs`](packages/cli/modules/specs/CHANGELOG.md) | `specs collect` | read-only | 0.2.0 | On by default |
| [`gpu`](packages/cli/modules/gpu/CHANGELOG.md) | `gpu devices` | read-only | 0.2.0 | On by default |
| [`health`](packages/cli/modules/health/CHANGELOG.md) | `health check` | read-only | 0.2.0 | On by default |
| [`logs`](packages/cli/modules/logs/CHANGELOG.md) | `logs read\|follow` | read-only | 0.2.0 | On by default, but reads nothing until you list units in `settings.logs.units` |
| [`power`](packages/cli/modules/power/CHANGELOG.md) | `power plan\|apply` | mutating | 0.2.0 | `hx plugin enable power` |
| [`wake`](packages/cli/modules/wake/CHANGELOG.md) | `wake targets\|send` | mutating | 0.2.0 | `hx plugin enable wake`, then list `settings.wake.targets` |
| [`gap`](packages/cli/modules/gap/CHANGELOG.md) | `gap add\|list\|show\|close` | mutating | 0.2.0 | `hx plugin enable gap` |
| [`svc`](packages/cli/modules/svc/CHANGELOG.md) | `svc list\|status\|start\|stop\|restart` | mutating | 0.2.0 | `hx plugin enable svc`, then list `settings.svc.units` to allow changes |
| [`docker`](packages/cli/modules/docker/CHANGELOG.md) | `docker containers\|topology\|logs\|action` | mutating | 0.2.0 | `hx plugin enable docker`, then list `settings.docker.containers` to allow actions |
| [`jobs`](packages/cli/modules/jobs/CHANGELOG.md) | `jobs list\|status\|run` | mutating | 0.2.0 | `hx plugin enable jobs`, then list `settings.jobs.timers` to allow runs |
| [`secrets`](packages/cli/modules/secrets/CHANGELOG.md) | `secrets list\|check\|set\|rm\|expiry` | sensitive | 0.2.0 | By hand only: add it and all its settings to the host config |
| [`audit`](packages/cli/modules/audit/CHANGELOG.md) | `audit list` | sensitive | 0.2.0 | `hx plugin enable audit`; node owner only |

Restart the host after changing its config. 0.2.0 also has short forms (`hx @nas logs nginx -f`, `hx @nas svc restart nginx`, `hx @nas disk`, `hx @nas audit`), a fleet verdict (`hx health`: exit 0 ok, 1 warn, 2 fail) and hardware change tracking (`hx @all specs --diff`). Each name links to the plugin's changelog; the [plugin reference](https://hamadtheironside.github.io/hx/docs/plugin-reference/) lists flags and settings.

You can also write your own module in TypeScript with [`@hx-exec/sdk`](packages/sdk/). The [examples gallery](packages/cli/examples/) (0.2.0) has ready host configs, local modules and MCP client entries. Plugins and modules are not sandboxed.

## Links

- [Website](https://hamadtheironside.github.io/hx/), [docs](https://hamadtheironside.github.io/hx/docs/) and [plugin catalog](https://hamadtheironside.github.io/hx/plugins/)
- [Quickstart](https://hamadtheironside.github.io/hx/docs/quickstart/), [configuration](https://hamadtheironside.github.io/hx/docs/configuration/) and [writing a module](https://hamadtheironside.github.io/hx/docs/writing-a-module/)
- [Updates](https://hamadtheironside.github.io/hx/docs/updates/) and the [update channel design](docs/update-channel.md)
- [Trust model](https://hamadtheironside.github.io/hx/security/) and [reporting security issues](SECURITY.md)
- [Contributing](CONTRIBUTING.md): issues welcome, no SLA. [Releasing](docs/releasing.md)

## License

[MIT](LICENSE). Your modules are yours, on any terms.
