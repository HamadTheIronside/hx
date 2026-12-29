import { expect, test } from "bun:test";
import { pluginCommand } from "../src/plugin-list.ts";
import { buildSpec, hostClient as client } from "./helpers.ts";

test("plugin list labels a server host, which advertises no catalog", async () => {
  // Such a host serves the well-known documents itself and advertises no catalog.
  const full = buildSpec(["system"], { "/.well-known/hx": { get: { operationId: "system.wellKnown", summary: "Describe this host", responses: {} } } });
  const server = client(request => Response.json(new URL(request.url).pathname === "/.well-known/hx"
    ? { node: "lab", version: "x", contractHash: "server", openapi: "/.well-known/hx/openapi.json" } : full));
  try {
    expect(await pluginCommand({ selector: "lab", rest: ["plugin", "list"], json: true, direct: true }, server.deps)).toBe(0);
    expect(JSON.parse(server.out())).toEqual([{ node: "lab", status: "server host (no light-host plugin catalog)" }]);
  } finally { server.cleanup(); }
});
