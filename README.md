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
[{"node":"nas","status":"ok"}]

$ hx @nas
[{"module":"rootfs","action":"usage","summary":"Space on this node's root filesystem","flags":[]}]

$ hx @nas rootfs usage
{"sizeBytes":500000000000,"availBytes":260000000000}
```

## Status

**Pre-release. You can't install hx from this repository yet.** It holds [documentation](https://hamadtheironside.github.io/hx/docs/) ([website source](site/)), the license and the [SDK source](packages/sdk/). The client, the host and an installer are not published here.

| | What it does today |
| --- | --- |
| Public client | Lists tailnet nodes, lists a node's commands, calls read-only JSON `GET` commands. Prints JSON. |
| Full build (not yet published) | Also hosts modules (`hx host`), sends writes, streams, and serves MCP. |

The public client embeds no command definitions. Everything it can call comes from the node you select, so private modules show up without a client rebuild. It has no `@all`, no writes and no streaming. There is no web UI.

## Quickstart

You need two machines signed in to Tailscale as the same user, one of them running an hx host. The [quickstart](https://hamadtheironside.github.io/hx/docs/quickstart/) walks through it.

```sh
hx nodes                    # which peers run a host
hx @nas                     # what nas offers
hx @nas rootfs usage        # call one command
```

## Write a module

A module is a TypeScript file that exports `procedures`, typed by [`@hx/sdk`](packages/sdk/). This one reports disk space, in the style of the built-in `disk.usage` reference module.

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

List your module files in a config next to them.

```json
{"modules": ["./rootfs.ts"]}
```

```sh
hx host --config ./host.json --check-config
hx host --config ./host.json
```

Only local files are loaded. There is no registry and no download step. Both commands run the module's top-level code with the host's privileges, so protect the config and the files. See [Writing a module](https://hamadtheironside.github.io/hx/docs/writing-a-module/) for the rules.

## Trust

Tailscale supplies identity, and hx sends no credentials of its own. A host listens on its Tailscale IPv4 address only and accepts devices signed in as the same user as the node. Read [Concepts](https://hamadtheironside.github.io/hx/docs/concepts/) before exposing commands that change state.

## Licensing

hx is [MIT](LICENSE) licensed: the CLI, the host, `@hx/sdk` and this documentation. Your modules are yours, and you can license them on any terms, including private or proprietary.

## Roadmap

Not shipped yet, in no promised order and with no dates.

- Publish the core source.
- A checksum-verified installer with a pinned Bun.
- Hosting from a public build.
- A stable module API.

Linux x64 and macOS arm64 are the intended platforms. Hosting is built for Linux. hx is pre-1.0 and the module API may change.

## Support

I run this on my own fleet. Issues welcome, no SLA. I prefer [pull requests](CONTRIBUTING.md) over feature requests. [Report security issues privately](SECURITY.md).
