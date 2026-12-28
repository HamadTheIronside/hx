---
title: Writing a plugin
description: Build a command and load it on a host.
---

:::caution[Pre-1.0]
The API may change. For types and tests, `npm i -D @hx-exec/sdk`; a host supplies it at run time.

Hosts also accept the package's old name, `@hx/sdk`.
:::

## A complete plugin

Your own plugin is one TypeScript file. The host config lists it under `modules`, and the SDK builds it with `defineModule`: both keep the older word for a plugin.

```ts
// rootfs.ts
import { defineModule } from "@hx-exec/sdk";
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

`defineModule` gives every procedure in the array the same plugin name. Use `defineProcedure` for a single procedure with its own `module` field.

## Fields

| Field | Meaning |
| --- | --- |
| `action`, `summary` | The command name and its one-line help. |
| `method`, `path` | `GET` or `POST`, and the host route. |
| `hx` | `readOnly`, `scope` such as `read` or `actions`, and optionally `confirm`. |
| `query`, `requiredQuery` | JSON Schema for each query parameter. These become command flags. |
| `body` | JSON Schema for a `POST` body. |
| `response` | JSON Schema for the result. `x-hx-format` is a display hint for the client. |
| `handler` | An async function. It returns a JSON value or a `Response`. |

The handler receives `url`, `request`, `node`, `peer`, `client` (the caller's `login` and machine `node`) and `otherWrites()`. The host checks each request against your `query`, `requiredQuery` and `body` schemas before the handler runs and answers 400 with what is wrong, so keep to the [checked keywords](/hx/docs/sdk-reference/#schema). Rules a schema cannot say, such as an allowlist, stay in the handler.

## Load it

Put `host.json` next to the plugin file.

```json
{"plugins": ["disk"], "modules": ["./rootfs.ts"]}
```

Leave out `plugins` and the host serves only your own plugins.

```console
$ hx host --config ./host.json --check-config
Host config OK (plugins: disk; 1 local procedures)
$ hx host --config ./host.json
```

From another of your devices, with your host's node name in place of `nas`:

```console
$ hx @nas rootfs usage
Size   466 GiB
Avail  242 GiB
```

Restart the host after editing a plugin.

The [examples gallery](https://github.com/HamadTheIronside/hx/tree/main/packages/cli/examples/plugins) has a read plugin and a write plugin that are checked by tests.

## Errors

An ordinary thrown error answers `500`. To tell the caller what went wrong, use `fail` from the SDK.

```ts
import { fail } from "@hx-exec/sdk";

if (!bed) fail(400, "Missing bed", "pass --bed <name>");
```

## Rules

- Paths in `modules` are local files, absolute or relative to the config.
- Each file exports a nonempty array named `procedures`, or [`routes`](/hx/docs/sdk-reference/#route), or both. It may also export [`start`](/hx/docs/sdk-reference/#start). A file may export only [`jobs`](/hx/docs/sdk-reference/#jobs).
- Plugin names use lowercase letters and digits. Actions may also use capitals. Both start with a lowercase letter.
- Each `<plugin>.<action>` ID and each method and path must be unique, including against enabled plugins.
- Paths under `/.well-known/hx` are reserved.
- Don't name a plugin after a [built-in command](/hx/docs/cli-reference/#built-in-commands), or the client can't reach it.
- The host supplies `@hx-exec/sdk`. Bundle any other dependency locally.
- `--check-config` and `hx host` both execute your plugin files' top-level code with the host's privileges. Load only code you trust.

## Commands that change state

Set `method: "POST"` and `readOnly: false`, and describe the input in `body`. Its properties become flags. The client asks before any such call, or takes `--yes`.

```ts
export const procedures = defineModule("greenhouse", [{
  action: "water",
  summary: "Water the beds",
  method: "POST",
  path: "/water",
  body: { type: "object", properties: { litres: { type: "integer", minimum: 1, maximum: 50 } }, required: ["litres"] },
  hx: { readOnly: false, scope: "actions" },
  response: { type: "object" },
  handler: async ({ request }) => {
    const { litres } = (await request.json()) as { litres: number };
    if (!Number.isInteger(litres) || litres < 1 || litres > 50) {
      return Response.json({ error: "litres must be 1 to 50" }, { status: 400 });
    }
    return { watered: litres };
  },
}]);
```

```console
$ hx @nas greenhouse water --litres 3
greenhouse water changes state on @nas. Continue? [y/N] y
Watered  3
```

The client checks flags against your schema and so does the host. With `confirm: true` in `hx`, the client also sends `confirm: true` in the body, which the handler can require. Declare `confirm` in the `body` schema when you do.

## Moving files

A procedure can move raw bytes instead of JSON: `download: true` returns a file, `upload: {}` receives one, and `upload: { status: "uploadStatus" }` makes the upload resumable. The client verifies size and SHA-256 and never overwrites a local file. See [Files](/hx/docs/sdk-reference/#files). The [`inbox`](/hx/docs/plugin-reference/#inbox) plugin is a full example.

## Keep it testable

The official `disk` plugin is a factory, `diskPlugin(deps)`. The host passes in filesystem readers and a deadline, and tests pass in fakes. Do the same when your handler touches the system.
