# @hx-exec/sdk

Dependency-free TypeScript package for writing your own hx plugins. Licensed under [MIT](LICENSE). It is pre-1.0 and the API may change.

## Getting it

A host supplies the SDK to the plugins it loads, so a plugin needs no install to run. For types and tests in your own project:

```sh
npm install --save-dev @hx-exec/sdk
```

The package has no version of its own: each hx release publishes it to npm at the release's version, and attaches the same tarball to the [GitHub release](https://github.com/HamadTheIronside/hx/releases/latest). Hosts still accept imports of the old name `@hx/sdk`.

## Publishing

The [publish workflow](../../.github/workflows/publish-sdk.yml) publishes this package with npm [trusted publishing](https://docs.npmjs.com/trusted-publishers) (GitHub OIDC): no npm token is stored, only the publish job can request the identity, and it installs no dependencies. It runs on a `v*` tag or by hand, adds provenance and skips a version already on npm.

## A plugin

```ts
import { defineModule } from "@hx-exec/sdk";

export const procedures = defineModule("weather", [{
  action: "reading", summary: "Read the temperature", method: "GET", path: "/temperature",
  hx: { readOnly: true, scope: "read" },
  response: { type: "object", properties: { degrees: { type: "number" } } },
  handler: async () => ({ degrees: 21 }),
}]);
```

Export them as `procedures` from a file and list it under `modules` in a host config (the config key, and `defineModule`, keep the older word for a plugin). For one procedure with an explicit `module` field, use `defineProcedure`. The host validates operation IDs and routes when registering procedures. Handlers must validate their inputs.

`Procedure` describes a route and its handler. `ProcedureContext` supplies the request, URL, node, peer and count of other active writes via `otherWrites()`. `HxExtension` describes operation metadata and `Schema` holds plain JSON Schema.

## Errors for the caller

An ordinary thrown error makes the host answer `500` and log it. To tell the caller what went wrong, throw `ProcedureError` or call `fail` with a status from 400 to 599 and an optional hint:

```ts
import { fail, ProcedureError } from "@hx-exec/sdk";

if (!bed) fail(400, "Missing bed", "pass --bed <name>");
if (!online) throw new ProcedureError(503, "Sensor offline", { hint: "check the USB cable" });
```

The message and hint reach the caller verbatim, so keep secrets and internal paths out of them. `isProcedureError(e)` also recognises an error from another copy of this package.

## Secret access and audit

A procedure that handles secrets sets `hx.access: "secret"`. The host then re-checks the caller on every call with a fresh Tailscale whois, refuses tagged nodes and any login but the node's owner, and passes that login as `ctx.caller`. Clients never send such a call to several hosts, and `hx mcp` leaves its writes out unless started with `--allow-secrets-writes`. Mark a request field that carries a secret with `writeOnly: true`: the CLI reads it from a hidden prompt or stdin, never from a flag.

`ctx.audit(row)` resolves once the row is recorded and rejects when it could not be. Rows hold names, outcomes and ids, never a secret, request body or upstream error. A host without a sink leaves `ctx.audit` unset, so a procedure that must be audited should refuse to run.

## Operator work, routes and background work

- `operatorOnly: true` runs a procedure's commands as the host config's `operator` account through `ctx.runOperator`. Only the node's owner can call it.
- `timeoutSeconds` and `maxBodyBytes` on a procedure or route replace the host's 45 s idle timeout and 32 KiB body limit.
- Export `routes` (`Route[]`) for a proxy or agent on a path prefix. Routes are not listed as commands and need the `write` ceiling.
- Export `start(signal)` for background work. The host aborts `signal` on shutdown and waits for it.
- Export `jobs` (`PluginJob[]`: `name`, `summary`, five-field cron `schedule`, `run(signal)`) for scheduled work. The `jobs` plugin lists them and can run one now.

See [Writing a plugin](https://hamadtheironside.github.io/hx/docs/writing-a-plugin/) for the fields, the loading rules and how to keep a plugin testable.
