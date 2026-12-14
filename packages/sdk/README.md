# @hx-exec/sdk

Dependency-free TypeScript package for hx host modules. Licensed under
[MIT](LICENSE). It is pre-1.0 and not on a package registry yet: each [release](https://github.com/HamadTheIronside/hx/releases/latest) carries it as `hx-exec-sdk-<version>.tgz`.

The package was named `@hx/sdk`. v0.1.0 ships it under that name (`hx-sdk-0.1.0.tgz`) and its host supplies only
`@hx/sdk`, so import that with v0.1.0. Later builds supply `@hx-exec/sdk` and still accept `@hx/sdk`.

```ts
import { defineModule } from "@hx-exec/sdk";

export const procedures = defineModule("weather", [{
  action: "reading", summary: "Read the temperature", method: "GET", path: "/temperature",
  hx: { readOnly: true, scope: "read" },
  response: { type: "object", properties: { degrees: { type: "number" } } },
  handler: async () => ({ degrees: 21 }),
}]);
```

Export them as `procedures` from a file and list it under `modules` in a host
config. For one procedure with an
explicit `module` field, use `defineProcedure`. The host validates operation IDs
and routes when registering procedures. Handlers must validate their inputs.

`Procedure` describes a route and its handler. `ProcedureContext` supplies the
request, URL, node, peer and count of other active writes via `otherWrites()`.
`HxExtension` describes operation metadata and `Schema` holds plain JSON Schema.

See [Writing a module](https://hamadtheironside.github.io/hx/docs/writing-a-module/) for the fields, the loading
rules and how to keep a module testable.
