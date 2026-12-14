---
layout: default
title: Writing a module
---
# Writing a module

**Pre-release.** The API may change. `@hx/sdk` is not published to a package registry, and loading a module needs a full-build host, which is not published yet.

## A complete module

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

`defineModule` gives every procedure in the array the same module name. Use `defineProcedure` for a single procedure with its own `module` field.

## Fields

| Field | Meaning |
| --- | --- |
| `action`, `summary` | The command name and its one-line help. |
| `method`, `path` | `GET` or `POST`, and the host route. |
| `hx` | `readOnly`, `scope` such as `read` or `actions`, and optionally `confirm`. |
| `query`, `requiredQuery` | JSON Schema for each query parameter. These become command flags. |
| `body` | JSON Schema for a `POST` body. |
| `response` | JSON Schema for the result. `x-hx-format` is a display hint for the full client. |
| `handler` | An async function. It returns a JSON value or a `Response`. |

The handler receives `url`, `request`, `node`, `peer` and `otherWrites()`. The host does not validate inputs against your schemas, so validate them in the handler.

## Load it

Put `host.json` next to the module.

```json
{"modules": ["./rootfs.ts"]}
```

```console
$ hx host --config ./host.json --check-config
Host config OK (1 local procedures)
$ hx host --config ./host.json
```

From another of your devices, run `hx @nas rootfs usage`, with your host's node name in place of `nas`. Restart the host after editing a module.

## Rules

- Paths in `modules` are local files, absolute or relative to the config. `modules` is the only key.
- Each file exports a nonempty array named `procedures`.
- Module names use lowercase letters and digits. Actions may also use capitals. Both start with a lowercase letter.
- Each `module.action` and each method and path must be unique, including against built-ins.
- Don't use paths under `/.well-known/hx`, `/secret/`, `/check/`, `/deploy/`, `/infra/` or `/internal/`. They are reserved.
- The host supplies `@hx/sdk`. Bundle any other dependency locally.
- `--check-config` and `hx host` both execute module initializers with the host's privileges. Load only code you trust.

## Commands that change state

Set `method: "POST"` and `readOnly: false`. With `confirm: true`, the full client asks for confirmation or takes `--yes`, then sends `confirm: true` in the body. The host does not enforce this. If your command needs it, declare a `body` schema and check `confirm` in the handler. The public client refuses all writes.

## Keep it testable

The built-in `disk` module is a factory, `diskModule(deps)`. The host passes in filesystem readers and a deadline, and tests pass in fakes. Do the same when your handler touches the system.

[Back to the guides](index.md)
