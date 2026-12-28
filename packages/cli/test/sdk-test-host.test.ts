import { expect, test } from "bun:test";
import { defineModule, testHost } from "@hx-exec/sdk";

const procedures = defineModule("weather", [{
  action: "reset", summary: "Reset", method: "POST", path: "/reset", hx: { readOnly: false, scope: "actions" }, response: {},
  handler: async ({ peer }) => ({ peer }),
}]);
const routes = [{ prefix: "/proxy", handler: async () => new Response("proxied") }];

test("testHost serves routes, takes a peer per request and holds a read ceiling", async () => {
  const host = testHost(procedures, { routes });
  expect(await host.get("/proxy/a")).toEqual({ status: 200, body: "proxied" });
  expect(await (await host.fetch(new Request("http://host/reset", { method: "POST" }), "100.64.0.9")).json()).toEqual({ peer: "100.64.0.9" });
  const reader = testHost(procedures, { routes, ceiling: "read" });
  expect((await reader.post("/reset")).status).toBe(403);
  expect((await reader.get("/proxy")).status).toBe(403);
  expect(() => testHost([...procedures, ...procedures])).toThrow("repeated operationId");
});
