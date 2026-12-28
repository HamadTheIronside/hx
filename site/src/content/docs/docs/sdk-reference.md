---
title: SDK reference
description: The types and helpers exported by @hx-exec/sdk.
---

`@hx-exec/sdk` is a dependency-free TypeScript package, MIT licensed. It is on npm and in each release, at the hx version. The API may change. A host supplies it to the plugins it loads, under this name and its old name `@hx/sdk`. The [source](https://github.com/HamadTheIronside/hx/blob/main/packages/sdk/src/index.ts) is the authority.

## Helpers

| Export | Does |
| --- | --- |
| `defineModule(plugin, procedures)` | Gives every procedure in the array the same plugin name (its `module` field) and returns the array. |
| `defineCommands(commands)` | Returns your [client commands](#command) with their types checked. |
| `defineProcedure(procedure)` | Returns one procedure that has its own `module` field. |
| `ProcedureError(status, message, { hint })` | An error the caller sees, with a status from 400 to 599. |
| `fail(status, message, hint?)` | Throws a `ProcedureError`. |
| `isProcedureError(e)` | True for a `ProcedureError`. |

A plugin file exports the result as `procedures`. It may also export [`routes`](#route) a [`start`](#start) function and scheduled [`jobs`](#jobs).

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
| `responseImage` | `"image/jpeg" \| "image/png"` | The handler may return a `Response` with this image instead of JSON. See [Output and options](/hx/docs/cli-reference/#output-and-options). |
| `download` | `true` | A `GET` returns a file. See [Files](#files). |
| `upload` | `{ status? }` | A `POST` receives a file, optionally resumable. See [Files](#files). |
| `operatorOnly` | `boolean` | Runs as the host config's [`operator`](/hx/docs/configuration/#operator) account through `runOperator`. Node owner only. |
| `timeoutSeconds` | `number` | How long the connection may sit idle during the call. `0` means no limit. Default: 45. |
| `maxBodyBytes` | `number \| "none"` | The largest request body accepted. Default: 32 KiB. Set it, or `"none"`, on an upload. |
| `handler` | `(ctx) => Promise<unknown>` | Returns a JSON value or a `Response`. |

## `HxExtension`

| Field | Type | Meaning |
| --- | --- | --- |
| `readOnly` | `boolean` | The call changes nothing, whatever the method. |
| `scope` | `string` | Such as `read` or `actions`. Informational. |
| `confirm` | `boolean` | The client sends `confirm: true` in the body. It asks before any call that isn't read-only, with or without this. |
| `confirmToken` | `string` | Names the body field that carries a token from an earlier preview. |
| `access` | `"secret"` | The host re-checks the node owner on every call; see [secrets](/hx/docs/plugin-reference/#secrets). |

## `ProcedureContext`

| Field | Meaning |
| --- | --- |
| `url` | The request URL. Read query parameters from it. |
| `request` | The request. |
| `node` | This host's node name. |
| `peer` | The caller's address. |
| `client` | The caller's `login` (none for a tagged node) and machine `node`. |
| `caller` | The verified owner login, only for `access: "secret"`. |
| `audit(row)` | The host's audit log, when it has one. Never put a secret in a row. |
| `otherWrites()` | Number of other writes in progress. |
| `runOperator` | Only for operator-only procedures. Uses `OperatorContext`. |

## Files

A procedure moves raw bytes instead of JSON when it declares one of these. The client refuses to send either to
several nodes at once, and `hx mcp` offers them only with `--allow-files`.

- `download: true` (GET): return `fileResponse(body, { size, sha256, name })`. The client writes a new `--out` file
  (default: `name`, reduced to a safe base name, in the current folder), never overwrites, and keeps nothing unless
  size and SHA-256 match.
- `upload: {}` (POST, no `body`): the request body is the file from `--file`. Declare `size` or `sha256` query
  parameters and the client fills them in. One attempt: a lost response is reported as uncertain.
- `upload: { status: "uploadStatus" }`: resumable. Declare `id`, `offset` and `size` (and `sha256` if wanted) in the
  query and return `UploadProgress` with `UPLOAD_PROGRESS_SCHEMA` from both actions.

A resumable upload follows these rules:

- A request carries the file's bytes from `offset` and may end early. Store what arrives, and answer
  `{ state: "receiving", offset }` until you hold `size` bytes.
- An `offset` other than what you hold is a 409. So is an `id` that holds different content. The same `id` and
  content again answers its current state, so a repeated request is harmless.
- The status action takes `id` and answers the same shape, or 404 when it holds nothing.
- While you check the whole file, answer `checking`; the client asks again until `done` (print `result`) or
  `failed` (print `error`).
- To limit concurrent uploads, answer 429; the client waits and retries.

Set `maxBodyBytes` to the largest file you accept, or `"none"`. The host passes upload bodies on as they arrive;
read `request.body` chunk by chunk instead of `request.arrayBuffer()`. The client gives up after four minutes without
progress, never after a total time, and `timeoutSeconds` defaults to 255 idle seconds for a transfer.

## `Route`

A route answers every request on its path prefix that no procedure answers. Use one for a proxy, or for an agent
that another program calls. Routes are not commands. They don't appear in the host's documents, and the client
doesn't list them.

| Field | Type | Meaning |
| --- | --- | --- |
| `prefix` | `string` | Such as `/gpu`. Matches `/gpu` and everything below it. Not under `/.well-known/hx`. |
| `handler` | `(request, { node, peer }) => Promise<Response>` | Answers the request. |
| `timeoutSeconds`, `maxBodyBytes` | `number` | As on `Procedure`. |

The gate admits the same callers as for procedures, but a route needs the `write` ceiling. Anything more, such as
accepting only one peer address, is up to the handler.

## `start`

`export async function start(signal: AbortSignal)` runs background work for as long as the host runs. The host
calls it at startup, not for `--check-config`. It aborts `signal` on shutdown and waits for the returned promise
before it exits. If `start` throws, the host logs the error and keeps serving.

## `jobs`

`export const jobs: PluginJob[]` declares scheduled work. The host runs it whether or not the `jobs` plugin is
enabled. `--check-config` validates the entries.

```ts
import type { PluginJob } from "@hx-exec/sdk";

export const jobs: PluginJob[] = [
  { name: "cleanup", summary: "Delete old downloads", schedule: "20 * * * *", run: async (signal) => cleanup(signal) },
];
```

| Field | Type | Meaning |
| --- | --- | --- |
| `name` | `string` | Unique on the host: letters, digits, `_` and `-`. |
| `summary` | `string` | One line. |
| `schedule` | `string` | Five-field cron expression (numbers, `*`, lists, ranges, `/step`) in the host's local time. |
| `run` | `(signal) => void \| Promise<void>` | The work. `signal` aborts when the host stops. |

A job never overlaps itself: a run that is due while the last one is still going is skipped. A failure is logged and
not retried. Run state is kept in memory and lost on restart.

With the `jobs` plugin enabled, `hx @<node> jobs list` shows these jobs beside the timers, `jobs status` reads one and
`jobs run --timer <name> --yes` starts one now.

## `Command`

A command of your own for the client. A file exports a list of them as `commands`, and the client config [names each one](/hx/docs/configuration/#your-own-commands).

| Field | Type | Meaning |
| --- | --- | --- |
| `name` | `string` | Lowercase letters, digits and hyphens. |
| `summary` | `string` | One line in `hx help`. |
| `usage` | `string` | What `--help` prints. Without it, `--help` reaches your command in `argv`. |
| `nodes` | `boolean` | Also answer `hx @<node> <name>`. |
| `run` | `(ctx) => number \| void` | Runs the command, or returns a promise. The number is the exit code; nothing means `0`. |

`run` gets `argv` (everything typed after `hx`), `args` (the words after the name, without hx's own options), `node`, `json`, `yes`, `signal`, `out(text)` and `err(text)`.

## `Schema`

Plain JSON Schema. The host publishes it and checks every request's `query`, `requiredQuery` and `body` against it before the handler runs, answering 400 with the field and never its value. Checked keywords: `type`, `enum`, `const`, `anyOf`, `oneOf`, `allOf`, `pattern`, `minLength`, `maxLength`, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`, `minItems`, `maxItems`, `items`, `properties`, `required` and `additionalProperties`.

The client uses two optional hints when it prints results:

| Hint | Values |
| --- | --- |
| `x-hx-format` | `bytes`, `bytes-per-sec`, `bytes-per-day`, `kib-per-sec`, `percent`, `celsius`, `duration-ms`, `duration-s`, `epoch-ms`, `epoch-s`, `iso`, `hidden` |
| `x-hx-summary` | Array of property names to show in a one-line summary. |
