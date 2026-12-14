---
title: SDK reference
description: The types and helpers exported by @hx-exec/sdk.
---

`@hx-exec/sdk` is a dependency-free TypeScript package, MIT licensed. It is **not on npm yet**: a [publish workflow](https://github.com/HamadTheIronside/hx/blob/main/.github/workflows/publish-sdk.yml) using npm trusted publishing is in place and has not published anything; each hx release tag publishes it at the same version. The API may change. A host supplies it to the modules it loads. It was named `@hx/sdk`, which is the only name hx v0.1.0 supplies; later builds accept both. The [source](https://github.com/HamadTheIronside/hx/blob/main/packages/sdk/src/index.ts) is the authority.

## Helpers

| Export | Does |
| --- | --- |
| `defineModule(module, procedures)` | Gives every procedure in the array the same module name and returns the array. |
| `defineProcedure(procedure)` | Returns one procedure that has its own `module` field. |
| `ProcedureError(status, message, { hint })` | **0.2.0.** An error the caller sees, with a status from 400 to 599. |
| `fail(status, message, hint?)` | **0.2.0.** Throws a `ProcedureError`. |
| `isProcedureError(e)` | **0.2.0.** True for a `ProcedureError`. |

A module file exports the result as `procedures`.

## `Procedure`

| Field | Type | Meaning |
| --- | --- | --- |
| `module` | `string` | Lowercase letters and digits, starting with a letter. Set by `defineModule`. |
| `action` | `string` | Command name, starting with a lowercase letter. |
| `summary` | `string` | One-line help. |
| `method` | `"GET" \| "POST"` | HTTP method. |
| `path` | `string` | Host route, unique with its method. |
| `hx` | `HxExtension` | Metadata the client uses. |
| `query` | `Record<string, Schema>` | Query parameters, which become command flags. |
| `requiredQuery` | `string[]` | Names in `query` that must be given. |
| `body` | `Schema` | Body of a `POST`. |
| `response` | `Schema` | Body of a `200` response. |
| `stream` | `boolean` | The response is server-sent events. |
| `operatorOnly` | `boolean` | Needs a host with an operator. `hx host` refuses a module that sets it. |
| `handler` | `(ctx) => Promise<unknown>` | Returns a JSON value or a `Response`. |

## `HxExtension`

| Field | Type | Meaning |
| --- | --- | --- |
| `readOnly` | `boolean` | The call changes nothing, whatever the method. |
| `scope` | `string` | Such as `read` or `actions`. Informational. |
| `confirm` | `boolean` | The client sends `confirm: true` in the body. It asks before any call that isn't read-only, with or without this. |
| `confirmToken` | `string` | Names the body field that carries a token from an earlier preview. |
| `access` | `"secret"` | **0.2.0.** The host re-checks the node owner on every call; see [secrets](/hx/docs/plugin-reference/#secrets). |

## `ProcedureContext`

| Field | Meaning |
| --- | --- |
| `url` | The request URL. Read query parameters from it. |
| `request` | The request. |
| `node` | This host's node name. |
| `peer` | The caller's address. |
| `caller` | **0.2.0.** The verified owner login, only for `access: "secret"`. |
| `audit(row)` | **0.2.0.** The host's audit log, when it has one. Never put a secret in a row. |
| `otherWrites()` | Number of other writes in progress. |
| `runOperator` | Only for operator-only procedures. Uses `OperatorContext`. |

## `Schema`

Plain JSON Schema. The host publishes it but does not validate against it.

The client uses two optional hints when it prints results:

| Hint | Values |
| --- | --- |
| `x-hx-format` | `bytes`, `bytes-per-sec`, `bytes-per-day`, `kib-per-sec`, `percent`, `celsius`, `duration-ms`, `duration-s`, `epoch-ms`, `epoch-s`, `iso`, `hidden` |
| `x-hx-summary` | Array of property names to show in a one-line summary. |
