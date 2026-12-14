// Example local module (read): how long this machine has been up. Load it from a host config:
//   {"modules": ["./uptime.ts"]}   then   hx @<node> uptime show
import { readFile } from "node:fs/promises";
import { defineModule } from "@hx-exec/sdk";

export const procedures = defineModule("uptime", [{
  action: "show",
  summary: "How long this machine has been up",
  method: "GET",
  path: "/uptime",
  hx: { readOnly: true, scope: "read" },
  response: {
    type: "object",
    required: ["seconds"],
    properties: { seconds: { type: "number", "x-hx-format": "duration-s" }, bootedAt: { type: "number", "x-hx-format": "epoch-ms" } },
  },
  handler: async () => {
    const seconds = Math.floor(Number((await readFile("/proc/uptime", "utf8")).split(" ")[0]));
    return { seconds, bootedAt: Date.now() - seconds * 1000 };
  },
}]);
