// The examples gallery (examples/) stays runnable: every host config passes the public host's config check,
// every local plugin loads, every MCP entry parses with hx mcp's flags, every relative link resolves and every
// `hx` command in the gallery names a served plugin action with flags it accepts.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Procedure } from "@hx-exec/sdk";
import { loadHostConfig } from "../src/host/config.ts";
import { HOST_CONFIG_SCHEMA } from "../src/host/config-schema.ts";
import { officialPlugins } from "../src/host/plugins.ts";
import { parseMcpFlags } from "../src/public/mcp.ts";
import { parseRepo } from "../src/dotfiles-repo.ts";
import { parseMeArgs, toolRules } from "../src/environment.ts";

const EXAMPLES = join(import.meta.dir, "../examples");
const README = join(EXAMPLES, "README.md");
const tmp = mkdtempSync(join(tmpdir(), "hx-examples-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
// What the public host supplies to plugins (publicSettings), pointed at a scratch directory.
const settings = { gap: { file: join(tmp, "gaps.json") } };
const files = (dir: string) => readdirSync(join(EXAMPLES, dir)).map((name) => join(EXAMPLES, dir, name)).sort();

describe("examples gallery", () => {
  test.each(files("hosts").map((f) => [f.slice(EXAMPLES.length + 1), f]))("%s passes the host config check", async (_, file) => {
    expect(JSON.parse(readFileSync(file, "utf8")).schemaVersion).toBe(HOST_CONFIG_SCHEMA);
    const loaded = await loadHostConfig(file, [], { settings });
    expect(loaded.plugins.length + loaded.local).toBeGreaterThan(0);
    expect(loaded.procedures.some((p) => p.operatorOnly)).toBe(false);
  });

  test("local plugins load with their read and write procedures", async () => {
    const loaded = await loadHostConfig(join(EXAMPLES, "hosts/custom-plugins.json"), [], { settings });
    const local = loaded.procedures.filter((p) => loaded.origins.get(p.module) === "module");
    expect(local.map((p) => `${p.module}.${p.action}:${p.hx.readOnly}`).sort()).toEqual(["files.get:true", "files.put:false", "motd.set:false", "motd.show:true", "uptime.show:true"]);
  });

  test.each(files("mcp").map((f) => [f.slice(EXAMPLES.length + 1), f]))("%s is a valid hx mcp entry", (_, file) => {
    const servers = (JSON.parse(readFileSync(file, "utf8")) as { mcpServers: Record<string, { command: string; args: string[] }> }).mcpServers;
    expect(Object.keys(servers).length).toBeGreaterThan(0);
    for (const server of Object.values(servers)) {
      expect(server.command).toBe("hx");
      expect(server.args[0]).toBe("mcp");
      const flags = parseMcpFlags(server.args.slice(1));
      for (const name of [...flags.plugins ?? [], ...flags.excludePlugins]) expect(Object.keys(officialPlugins)).toContain(name);
    }
  });

  test("every relative link in the gallery resolves", () => {
    const text = readFileSync(README, "utf8");
    const links = [...text.matchAll(/\]\(([^)#\s]+)\)/g)].map((m) => m[1]!).filter((l) => !/^[a-z]+:/.test(l));
    expect(links.length).toBeGreaterThan(10);
    for (const link of links) expect(existsSync(resolve(dirname(README), link)), link).toBe(true);
    // Every example file is listed in the gallery.
    for (const dir of ["hosts", "plugins", "mcp"]) for (const file of files(dir)) expect(text).toContain(`(${dir}/${file.split("/").pop()})`);
  });

  test("every hx command in the gallery names a served action and its flags", async () => {
    const official = Object.values(officialPlugins).flatMap((plugin) => plugin.procedures(undefined));
    const local = (await loadHostConfig(join(EXAMPLES, "hosts/custom-plugins.json"), [], { settings })).procedures;
    const procedures: Procedure[] = [...official, ...local];
    const blocks = [...readFileSync(README, "utf8").matchAll(/```sh\n([\s\S]*?)```/g)].flatMap((m) => m[1]!.split("\n"));
    const commands = blocks.map((line) => line.replace(/#.*$/, "").trim()).filter((line) => /^hx @\S+ [a-z]+ [a-z]+/.test(line));
    expect(commands.length).toBeGreaterThan(8);
    for (const command of commands) {
      const [, , module, action, ...rest] = command.split(/\s+/);
      const procedure = procedures.find((p) => p.module === module && p.action === action);
      expect(procedure, command).toBeDefined();
      const accepted = new Set([...Object.keys(procedure!.query ?? {}),
        ...Object.keys((procedure!.body as { properties?: object } | undefined)?.properties ?? {}), "yes", "json", "full",
        ...(procedure!.upload ? ["file"] : []), ...(procedure!.download ? ["out"] : [])]);
      for (const flag of rest.filter((w) => w.startsWith("--"))) expect(accepted.has(flag.slice(2)), `${command}: ${flag}`).toBe(true);
    }
  });
});

describe("example dotfiles", () => {
  const data = readFileSync(join(EXAMPLES, "dotfiles/.chezmoidata.toml"), "utf8");

  test("pinned tools skip absent architectures and reject malformed file hashes", () => {
    const data = `[sources.shared.demo]
tier = "base"
source = "pinned-binary"
release = "demo"
[releases.demo]
version = "1.0"
[releases.demo.linux-x64.files.demo]
sha256 = ["${"a".repeat(64)}"]`;
    expect(toolRules(data, "fedora", "base", "linux", "arm64")).toEqual([]);
    expect(() => toolRules(data, "fedora", "base", "linux", "x64")).toThrow();
  });

  test.each(["fedora", "debian", "macos"] as const)("the %s tool map parses for every profile", (family) => {
    const os = family === "macos" ? "darwin" : "linux";
    const names = (profile: "base" | "dev" | "server") => toolRules(data, family, profile, os, "arm64").map((r) => `${r.name}:${r.command}:${r.pkg}`);
    expect(names("server")).toEqual(["git:git:git"]);
    expect(names("base")).toEqual(["git:git:git", "fzf:fzf:fzf", "ripgrep:rg:ripgrep"]);
    expect(names("dev")).toContain(`fd:${family === "debian" ? "fdfind" : "fd"}:${family === "macos" ? "fd" : "fd-find"}`);
  });

  test("the gallery's commands parse", () => {
    const text = readFileSync(README, "utf8");
    const lines = [...text.matchAll(/```sh\n([\s\S]*?)```/g)].flatMap((m) => m[1]!.split("\n")).filter((l) => /^hx (?:init|me)\b/.test(l));
    expect(lines).toEqual(["hx init --environment --dotfiles ~/hx-example-dotfiles", "hx me status"]);
    expect(parseMeArgs(["status"], false, "usage")).toMatchObject({ action: "status" });
    expect(parseRepo("~/hx-example-dotfiles", "/home/alice").url).toBe("/home/alice/hx-example-dotfiles");
  });
});
