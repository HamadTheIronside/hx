// The client config's `commands` (your own, loaded from local files) and `prefer` (the node a plugin runs on).
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineModule } from "@hx-exec/sdk";
import { createCoreApp } from "../src/host/core.ts";
import { publicMain } from "../src/public.ts";
import { makeKit, tsStatus, type Kit } from "./helpers.ts";

let kit: Kit | undefined;
afterEach(() => { kit?.cleanup(); kit = undefined; });

/** Two nodes serving `greenhouse`; the config and command files go beside each other in the kit's home. */
function setup(opts: { offline?: string } = {}) {
  const hits: string[] = [];
  const nodes: Record<string, string> = { "100.64.0.1": "lab", "100.64.0.2": "shed" };
  const apps = Object.fromEntries(Object.entries(nodes).map(([ip, node]) => [ip, createCoreApp({ node, version: "t", onError: (e) => { throw e; },
    procedures: defineModule("greenhouse", [{ action: "reading", summary: "Read it", method: "GET", path: "/t", hx: { readOnly: true, scope: "read" },
      response: { type: "object" }, handler: async () => { hits.push(node); return { degrees: 21 }; } }]) })]));
  const k = kit = makeKit({ status: tsStatus([{ name: "lab", self: true, ip: "100.64.0.1" }, { name: "shed", ip: "100.64.0.2", online: opts.offline !== "shed" }]) });
  k.deps.hostUrl = (peer) => `http://${peer.ips[0]}:7710`;
  k.deps.fetch = async (url, init) => apps[new URL(url).hostname]!(new Request(url, init));
  const dir = join(k.deps.homedir, ".config/hx");
  mkdirSync(dir, { recursive: true });
  const file = (name: string, text: string) => { writeFileSync(join(dir, name), text); return join(dir, name); };
  const config = (body: object) => file("config.json", JSON.stringify(body));
  const run = async (...argv: string[]) => { const before = k.out().length; const code = await publicMain(argv, k.deps); return { code, out: k.out().slice(before) }; };
  return { deps: k.deps, hits, file, config, run };
}

const COMMANDS = `
  import { defineCommands } from "@hx-exec/sdk";
  export const commands = defineCommands([
    { name: "water-all", summary: "Water every bed", usage: "hx water-all [--json]",
      run: ({ args, json, yes, out }) => { out(JSON.stringify({ args, json, yes }) + "\\n"); return 3; } },
    { name: "greenhouse", summary: "Mine", nodes: true, run: ({ argv, node, out }) => out("mine " + argv.join(" ") + " " + node + "\\n") },
    { name: "nodes", summary: "Shadows a built-in", run: () => 9 },
  ]);`;

test("a command from the config runs with its arguments and exit code, and is listed in help", async () => {
  const { file, config, run } = setup();
  file("mine.ts", COMMANDS);
  config({ commands: { "water-all": "./mine.ts", nodes: "./mine.ts" } });
  expect(await run("water-all", "bed", "--slow", "--json", "--yes")).toEqual({ code: 3, out: '{"args":["bed","--slow"],"json":true,"yes":true}\n' });
  expect((await run("water-all", "--help")).out).toBe("usage: hx water-all [--json]\n  Water every bed\n");
  expect((await run("help", "water-all")).out).toContain("Water every bed");
  const help = (await run("help")).out;
  expect(help).toContain("your commands:\n  nodes       not used: hx has a built-in command of that name\n  water-all   Water every bed\n");
  expect((await run("nodes")).code).toBe(0);
});

test("a command may take a plugin's name; with a selector it answers only when it says so", async () => {
  const { file, config, run, hits } = setup();
  file("mine.ts", COMMANDS);
  config({ commands: { greenhouse: "./mine.ts" } });
  expect((await run("@shed", "greenhouse", "reading")).out).toBe("mine @shed greenhouse reading shed\n");
  file("plain.ts", COMMANDS.replace("nodes: true, ", ""));
  config({ commands: { greenhouse: "./plain.ts" } });
  expect((await run("@shed", "greenhouse", "reading", "--json")).out).toBe('{"degrees":21}\n');
  expect(hits).toEqual(["shed"]);
});

test("a broken command names its file and leaves the rest of hx working", async () => {
  const { file, config, run } = setup();
  file("bad.ts", "export const commands = [{}];");
  config({ commands: { water: "./bad.ts", dry: "./missing.ts" } });
  await expect(run("water")).rejects.toThrow('bad.ts): expected a named commands export');
  await expect(run("dry")).rejects.toThrow("missing.ts): expected a local file");
  expect((await run("help")).out).toContain("cannot load: command \"dry\"");
  expect((await run("@shed", "greenhouse", "reading")).code).toBe(0);
  config({ commands: { Water: "./bad.ts" } });
  expect((await run("help")).out).toContain("commands must map command names to files");
});

test("prefer names the node a plugin runs on, and no other node stands in for it", async () => {
  const { config, run, hits } = setup();
  await expect(run("greenhouse", "reading")).rejects.toThrow("choose @node or @all");
  config({ prefer: { greenhouse: "shed" } });
  await run("greenhouse", "reading");
  await run("@lab", "greenhouse", "reading");
  expect(hits).toEqual(["shed", "lab"]);
  kit!.cleanup();
  const away = setup({ offline: "shed" });
  away.config({ prefer: { greenhouse: "shed" } });
  await expect(away.run("greenhouse", "reading")).rejects.toThrow('set to run on @shed ("prefer" in the client config), which is offline');
  expect(away.hits).toEqual([]);
});

test("the shared config supplies commands and preferences to every account; your own entries win", async () => {
  const { deps, file, config, run, hits } = setup();
  file("mine.ts", COMMANDS);
  deps.sharedConfig = file("shared.json", JSON.stringify({ login: "root", update: { auto: true }, commands: { "water-all": "./mine.ts" }, prefer: { greenhouse: "lab" } }));
  expect((await run("water-all")).code).toBe(3);
  await run("greenhouse", "reading");
  config({ prefer: { greenhouse: "shed" } });
  await run("greenhouse", "reading");
  expect(hits).toEqual(["lab", "shed"]);
  const { readClientConfig } = await import("../src/public/login.ts");
  expect(await readClientConfig(deps)).toMatchObject({ update: { auto: false }, logins: {} });
  expect((await readClientConfig(deps)).login).toBeUndefined();
});
