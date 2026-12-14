![hx: one command line for every node on your tailnet](assets/poster.svg)

[![License: MIT](https://img.shields.io/github/license/HamadTheIronside/hx?labelColor=0d1117&color=3fb950)](LICENSE)
[![Release: pre-release](https://img.shields.io/badge/release-pre--release-3fb950?labelColor=0d1117&color=3fb950)](#status)
[![Platform: Linux and macOS](https://img.shields.io/badge/platform-linux%20%7C%20macOS-3fb950?labelColor=0d1117&color=3fb950)](#roadmap)
[![Runtime: Bun](https://img.shields.io/badge/runtime-Bun-3fb950?labelColor=0d1117&color=3fb950&logo=bun&logoColor=white)](https://bun.sh)
[![Network: Tailscale](https://img.shields.io/badge/network-Tailscale-3fb950?labelColor=0d1117&color=3fb950&logo=tailscale&logoColor=white)](https://tailscale.com)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-3fb950?labelColor=0d1117&color=3fb950)](CONTRIBUTING.md)
[![DCO sign-off required](https://img.shields.io/badge/DCO-sign--off-3fb950?labelColor=0d1117&color=3fb950)](https://developercertificate.org/)

When your fleet outgrows SSH aliases and hope, Kubernetes can feel like a lot just to find out which machine is running out of disk. With hx, each machine runs a small host that advertises typed commands, and one CLI discovers and calls them over Tailscale.

```console
$ hx nodes
NODE           ADDRESS     STATUS      VERSION             MODULES
laptop (this)  100.64.0.1  no hx host  -                   -
nas            100.64.0.2  ok          2026.12.14-abc1234  disk,rootfs

$ hx @nas
MODULE  ACTION  NODES  SUMMARY
disk    usage   nas    Filesystems, pools and physical disks of this machine
rootfs  usage   nas    Space on this node's root filesystem

$ hx @nas rootfs usage
Size   466 GiB
Avail  242 GiB
```

## Status

**Pre-release. You can't install hx from this repository yet.** The client and host are built, but their source and builds aren't published. What is here: [documentation](https://hamadtheironside.github.io/hx/docs/) ([website source](site/)), the license and the [SDK source](packages/sdk/).

| Part | State |
| --- | --- |
| Client: module commands with `@node` and `@all`, writes, streaming, `nodes`, `auth`, `init`, `ssh`, `run`, `cp`, `sync`, completion, MCP | Built, not published |
| Host: your modules, official plugins, Tailscale identity gate | Built, not published |
| Plugin catalog: `disk`, with `hx plugin list` | Built, not published |
| Documentation and `@hx/sdk` source | Published here |
| Compiled binaries, installer, `@hx/sdk` on npm | Planned |
| `hx plugin enable`, more plugins | Planned |

Output is readable text by default, and JSON with `--json`. The client embeds no command definitions: module commands come from the node you select, so private modules show up without a client rebuild. There is no web UI.

## Quickstart

You need two machines signed in to Tailscale as the same user. The [quickstart](https://hamadtheironside.github.io/hx/docs/quickstart/) walks through it.

```sh
hx host                     # on nas: serve the read-only plugins
hx nodes                    # which peers run a host
hx @nas                     # what nas offers
hx @nas disk usage          # call one command
```

## Write a module

A module is a TypeScript file that exports `procedures`, typed by [`@hx/sdk`](packages/sdk/). This one reports disk space.

```ts
// rootfs.ts
import { defineModule } from "@hx/sdk";
import { statfs } from "node:fs/promises";

const bytes = { type: "number", "x-hx-format": "bytes" };

export const procedures = defineModule("rootfs", [{
  action: "usage",
  summary: "Space on this node's root filesystem",
  method: "GET",
  path: "/rootfs",
  hx: { readOnly: true, scope: "read" },
  response: { type: "object", properties: { sizeBytes: bytes, availBytes: bytes } },
  handler: async () => {
    const s = await statfs("/");
    return { sizeBytes: s.blocks * s.bsize, availBytes: s.bavail * s.bsize };
  },
}]);
```

## Load it on a host

Name your module files, and any official plugins, in a config.

```json
{"plugins": ["disk"], "modules": ["./rootfs.ts"]}
```

```sh
hx host --config ./host.json --check-config
hx host --config ./host.json
```

With a config, the host serves only what it names. Without one, it serves the read-only [plugins](https://hamadtheironside.github.io/hx/plugins/). Modules are local files only: there is no registry and no download step. Both commands run a module's top-level code with the host's privileges, so protect the config and the files. See [Writing a module](https://hamadtheironside.github.io/hx/docs/writing-a-module/) for the rules.

## Trust

Tailscale supplies identity, and hx sends no credentials of its own. A host listens on its Tailscale IPv4 address only and accepts devices signed in as the same user as the node. It refuses a request whose `Host` header names something else, and browser cross-origin requests. Modules and plugins are not sandboxed. `ssh`, `run`, `cp` and `sync` use Tailscale SSH and follow your tailnet's SSH policy. Read the [trust model](https://hamadtheironside.github.io/hx/security/) before exposing commands that change state.

## Licensing

hx is [MIT](LICENSE) licensed: the CLI, the host, `@hx/sdk` and this documentation. Your modules are yours, and you can license them on any terms, including private or proprietary.

## Roadmap

Not shipped yet, in no promised order and with no dates.

- Publish the core source.
- Compiled binaries and a checksum-verified installer.
- `@hx/sdk` on npm.
- `hx plugin enable` and `disable`, and more plugins.
- A stable module API.

Linux x64 and macOS arm64 are the intended platforms. Hosting is built for Linux. hx is pre-1.0 and the module API may change.

## Support

I run this on my own fleet. Issues welcome, no SLA. I prefer [pull requests](CONTRIBUTING.md) over feature requests. [Report security issues privately](SECURITY.md).
