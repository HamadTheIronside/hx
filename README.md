# hx

one command line for every node on your tailnet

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

**Pre-release. You can't install hx from this repository yet.** It holds documentation and the license. The source, the SDK package and an installer are not published here.

| | What it does today |
| --- | --- |
| Public client | Lists tailnet nodes, lists a node's commands, calls read-only JSON `GET` commands. Prints JSON. |
| Full build (not yet published) | Also hosts modules (`hx host`), sends writes, streams, and serves MCP. |

The public client embeds no command definitions. Everything it can call comes from the node you select, so private modules show up without a client rebuild. It has no `@all`, no writes and no streaming. There is no web UI.

## Quickstart

You need two machines signed in to Tailscale as the same user, one of them running an hx host. The [quickstart](docs/quickstart.md) walks through it.

```sh
hx nodes                    # which peers run a host
hx @nas                     # what nas offers
hx @nas rootfs usage        # call one command
```

## Write a module

A module is a TypeScript file that exports `procedures`. This one reports disk space, in the style of the built-in `disk.usage` reference module.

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

Only local files are loaded. There is no registry and no download step. Both commands run the module's top-level code with the host's privileges, so protect the config and the files. See [Writing a module](docs/writing-a-module.md) for the rules.

## Trust

Tailscale supplies identity, and hx sends no credentials of its own. A host listens on its Tailscale IPv4 address only and accepts devices signed in as the same user as the node. Read [Concepts](docs/concepts.md) before exposing commands that change state.

## Licensing

| Part | License |
| --- | --- |
| Core (CLI and host) | [AGPL-3.0](LICENSE) with the [hx Module Exception](MODULE-EXCEPTION.md) |
| `@hx/sdk`, the module API | [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) |
| Your modules | Your choice, including private or proprietary, if they use only the public `@hx/sdk` API. |

Modules load into the AGPL-licensed host process, so the SDK's Apache license is not enough on its own. The [hx Module Exception](MODULE-EXCEPTION.md) is an additional permission under section 7 of the AGPLv3: a module that interacts with hx only through the public module interface does not have to be licensed under the AGPL. It does not cover changes to hx itself or code copied from the core. This is a summary; the exception text governs.

## Roadmap

Not shipped yet, in no promised order and with no dates.

- Publish the core and `@hx/sdk` source.
- A checksum-verified installer with a pinned Bun.
- Hosting from a public build.
- A stable module API.

Linux x64 and macOS arm64 are the intended platforms. Hosting is built for Linux. hx is pre-1.0 and the module API may change.

## Support

I run this on my own fleet. Issues welcome, no SLA. I prefer [pull requests](CONTRIBUTING.md) over feature requests. [Report security issues privately](SECURITY.md).
