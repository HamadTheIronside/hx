---
title: Writing a module
description: Build a command and load it on a host.
---

:::caution[Pre-1.0]
The API may change. `@hx-exec/sdk` is not on a package registry yet: use the SDK tarball from the [latest release](https://github.com/HamadTheIronside/hx/releases/latest) or the [source](https://github.com/HamadTheIronside/hx/tree/main/packages/sdk).

The package was named `@hx/sdk`. With hx v0.1.0, import `@hx/sdk`: its host supplies only that name. Later builds supply `@hx-exec/sdk` and still accept the old name.
:::

## A complete module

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

`defineModule` gives every procedure in the array the same module name. Use `defineProcedure` for a single procedure with its own `module` field.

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

The handler receives `url`, `request`, `node`, `peer` and `otherWrites()`. The host does not validate inputs against your schemas, so validate them in the handler.

## Load it

Put `host.json` next to the module.

```json
{"plugins": ["disk"], "modules": ["./rootfs.ts"]}
```

Leave out `plugins` and the host serves only your modules.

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

Restart the host after editing a module.

The [examples gallery](https://github.com/HamadTheIronside/hx/tree/main/packages/cli/examples/modules) has a read module and a write module that are checked by tests (0.2.0).

## Errors (0.2.0)

An ordinary thrown error answers `500`. To tell the caller what went wrong, use `fail` from the SDK. v0.1.0 doesn't supply it: return a `Response` with the status instead.

```ts
import { fail } from "@hx-exec/sdk";

if (!bed) fail(400, "Missing bed", "pass --bed <name>");
```

## Rules

- Paths in `modules` are local files, absolute or relative to the config.
- Each file exports a nonempty array named `procedures`.
- Module names use lowercase letters and digits. Actions may also use capitals. Both start with a lowercase letter.
- Each `module.action` and each method and path must be unique, including against enabled plugins.
- Paths under `/.well-known/hx` are reserved.
- Don't name a module after a [built-in command](/hx/docs/cli-reference/#built-in-commands), or the client can't reach it.
- The host supplies `@hx-exec/sdk`. Bundle any other dependency locally.
- `--check-config` and `hx host` both execute module initializers with the host's privileges. Load only code you trust.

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

The client checks flags against your schema, but the host does not, so check again in the handler. With `confirm: true` in `hx`, the client also sends `confirm: true` in the body, which the handler can require. Declare `confirm` in the `body` schema when you do.

## Keep it testable

The built-in `disk` module is a factory, `diskModule(deps)`. The host passes in filesystem readers and a deadline, and tests pass in fakes. Do the same when your handler touches the system.
