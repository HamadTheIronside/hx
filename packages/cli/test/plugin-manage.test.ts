import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hostConfigPath, SYSTEM_HOST_CONFIG } from "../src/host/config-file.ts";
import { officialPlugins, readOnlyPreset, type PluginCatalog } from "../src/host/plugins.ts";
import { publicHostCommand } from "../src/host/public-host.ts";
import { capabilities, initHostSetup, managePlugin, parsePluginList } from "../src/plugin-manage.ts";
import { publicMain } from "../src/public.ts";
import { OFFICIAL_PLUGINS } from "../src/plugin-names.ts";
import { makeKit, tsStatus, type Kit, type KitOpts } from "./helpers.ts";

const kits: Kit[] = [];
afterEach(() => { kits.splice(0).forEach(k => k.cleanup()); });
function kit(options: KitOpts = {}) {
  const k = makeKit({ status: tsStatus([{ name: "lab", self: true }]), ...options });
  kits.push(k);
  return k;
}

const write = (path: string, body: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
};
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

// Stand-ins keep the mutating and sensitive cases independent of what the real plugins serve.
const stand = (name: string, access: "write" | "secret") => ({ summary: `Test ${name}`, access, changelog: "none", procedures: () => [{
  module: name, action: "go", summary: "Do it", method: "POST" as const, path: `/${name}`, hx: { readOnly: false, scope: "x" },
  response: { type: "object" }, handler: async () => ({}),
}] });
const catalog: PluginCatalog = { ...officialPlugins, power: stand("power", "write"), vault: stand("vault", "secret") };
const PRESET: string[] = [...readOnlyPreset()];
const REST = PRESET.filter(name => name !== "disk");

test("default host config: per account, system-wide for root", () => {
  const k = kit();
  expect(hostConfigPath(k.deps)).toBe(join(k.home, ".config/hx/host.json"));
  expect(hostConfigPath({ ...k.deps, env: { XDG_CONFIG_HOME: "/x" } })).toBe("/x/hx/host.json");
  expect(hostConfigPath({ ...k.deps, isRoot: true })).toBe(SYSTEM_HOST_CONFIG);
});

test("list, disable and enable through the public client; hx host picks the file up", async () => {
  const k = kit();
  const path = hostConfigPath(k.deps);
  const list = async () => {
    const out: string[] = [];
    expect(await publicMain(["plugin", "list", "--json"], { ...k.deps, out: s => out.push(s) })).toBe(0);
    return JSON.parse(out.join("")).find((p: { plugin: string }) => p.plugin === "disk");
  };
  expect(await list()).toMatchObject({ plugin: "disk", version: k.deps.version, risk: "read-only", enabled: true });
  expect(await publicMain(["plugin", "enable", "disk"], k.deps)).toBe(0);
  expect(k.out()).toContain("already enabled (read-only preset");
  expect(existsSync(path)).toBe(false);

  expect(await publicMain(["plugin", "disable", "disk"], k.deps)).toBe(0);
  expect(read(path)).toEqual({ plugins: REST });
  expect(k.out()).toContain("Not restarted.");
  expect((await list()).enabled).toBe(false);
  expect(await publicHostCommand(k.deps, { check: true })).toBe(0);
  expect(k.out()).toContain(`Host config OK (${path}; plugins: ${REST.join(", ")};`);

  expect(await publicMain(["plugin", "enable", "disk"], k.deps)).toBe(0);
  expect(read(path)).toEqual({ plugins: [...REST, "disk"] });
  expect(k.out()).toContain("disk (read-only):");
  expect(k.out()).toContain("disk usage");
  expect(readdirSync(dirname(path))).toEqual(["host.json"]);
  expect(k.spawned).toEqual([]); // never restarts anything
  expect(await publicMain(["plugin", "list"], k.deps)).toBe(0);
  expect(k.out()).toMatch(/disk +\S+ +enabled +read-only\n/);
});

test("--config edits that file and keeps its plugins and mode", async () => {
  const k = kit();
  const path = join(k.home, "etc", "host.json");
  write(join(k.home, "etc", "m.ts"), `import { defineModule } from "@hx-exec/sdk";
    export const procedures = defineModule("weather", [{ action: "reading", summary: "t", method: "GET", path: "/t",
      hx: { readOnly: true, scope: "read" }, response: { type: "object" }, handler: async () => ({}) }]);`);
  write(path, { plugins: ["disk"], modules: ["./m.ts"] });
  const mode = statSync(path).mode;
  expect(await publicMain(["plugin", "disable", "disk", `--config=${path}`], k.deps)).toBe(0);
  expect(read(path)).toEqual({ plugins: [], modules: ["./m.ts"] });
  expect(statSync(path).mode).toBe(mode);
  expect(k.out()).toContain(`hx host --config ${path}`);
});

test("the restart hint matches what the hx-host service reads", async () => {
  const k = kit({ exec: argv => argv[0] === "systemctl" ? { code: 0, stdout: "", stderr: "" } : undefined });
  expect(await managePlugin("disable", "disk", k.deps)).toBe(0);
  expect(k.out()).toContain(`service does not read this file (it reads ${SYSTEM_HOST_CONFIG}`);
  expect(k.spawned).toEqual([]);
});

test("disabling keeps other settings and asks before removing the plugin's own", async () => {
  const two: PluginCatalog = { ...catalog, disk: officialPlugins.disk as PluginCatalog[string] };
  const start = { plugins: ["disk", "power"], settings: { disk: {}, power: { a: 1 } } };
  const seed = (k: Kit) => { const path = hostConfigPath(k.deps); write(path, start); return path; };

  const headless = kit();
  const untouched = seed(headless);
  await expect(managePlugin("disable", "power", headless.deps, { catalog: two })).rejects.toThrow("pass --yes");
  expect(read(untouched)).toEqual(start);

  const no = kit({ tty: true, promptAnswer: false });
  seed(no);
  expect(await managePlugin("disable", "power", no.deps, { catalog: two })).toBe(1);
  expect(read(hostConfigPath(no.deps))).toEqual(start);

  expect(await managePlugin("disable", "power", headless.deps, { catalog: two, yes: true })).toBe(0);
  expect(read(untouched)).toEqual({ plugins: ["disk"], settings: { disk: {} } });
  expect(headless.out()).toContain("removes the settings for power");

  const init = kit();
  seed(init);
  await expect(initHostSetup(init.deps, "disk", { catalog: two, dryRun: false })).rejects.toThrow("pass --yes");
  expect(await (await initHostSetup(init.deps, "disk", { catalog: two, dryRun: false, yes: true }))!.run()).toBe(0);
  expect(read(hostConfigPath(init.deps))).toEqual({ plugins: ["disk"], settings: { disk: {} } });
});

test("a config that fails --check-config is left as it was", async () => {
  const k = kit();
  const path = hostConfigPath(k.deps);
  const broken = JSON.stringify({ plugins: [], modules: ["./missing.ts"] });
  write(path, broken);
  await expect(publicMain(["plugin", "enable", "disk"], k.deps)).rejects.toThrow(`host config ${path}: ./missing.ts`);
  expect(readFileSync(path, "utf8")).toBe(broken);
  expect(readdirSync(dirname(path))).toEqual(["host.json"]);

  write(path, "{nope");
  await expect(publicMain(["plugin", "disable", "disk"], k.deps)).rejects.toThrow("invalid JSON");
  expect(readFileSync(path, "utf8")).toBe("{nope");
  const link = join(k.home, "link.json");
  write(join(k.home, "real.json"), { plugins: [] });
  symlinkSync(join(k.home, "real.json"), link);
  await expect(managePlugin("enable", "disk", k.deps, { config: link })).rejects.toThrow("not a regular file");
});

test("a stale name can be disabled; unknown names, selectors and missing files are refused", async () => {
  const k = kit();
  const path = hostConfigPath(k.deps);
  write(path, { plugins: ["gone", "disk"] });
  expect(await publicMain(["plugin", "disable", "gone"], k.deps)).toBe(0);
  expect(read(path)).toEqual({ plugins: ["disk"] });
  await expect(publicMain(["plugin", "enable", "nope"], k.deps)).rejects.toThrow('unknown plugin "nope"; official plugins: audit, disk');
  await expect(publicMain(["plugin", "disable", "nope"], k.deps)).rejects.toThrow("unknown plugin");
  await expect(publicMain(["@all", "plugin", "enable", "disk"], k.deps)).rejects.toThrow("one node at a time");
  await expect(publicMain(["plugin", "enable"], k.deps)).rejects.toThrow("usage: hx plugin enable|disable");
  await expect(publicMain(["plugin", "list", "--config", join(k.home, "none.json")], k.deps)).rejects.toThrow("cannot read file");
});

test("mutating and sensitive plugins show what they allow and need a yes", async () => {
  expect(capabilities("power", catalog)).toBe("power (mutating): Test power\n  power go  Do it  [changes state]\n");
  expect(capabilities("vault", catalog)).toContain("vault (sensitive)");
  const headless = kit();
  await expect(managePlugin("enable", "power", headless.deps, { catalog })).rejects.toThrow("pass --yes");
  expect(headless.out()).toContain("[changes state]");
  expect(existsSync(hostConfigPath(headless.deps))).toBe(false);

  const no = kit({ tty: true, promptAnswer: false });
  expect(await managePlugin("enable", "vault", no.deps, { catalog })).toBe(1);
  expect(no.out()).toContain("nothing changed");
  expect(existsSync(hostConfigPath(no.deps))).toBe(false);

  const yes = kit({ tty: true, promptAnswer: true });
  expect(await managePlugin("enable", "power", yes.deps, { catalog })).toBe(0);
  // Enabling on top of no config keeps what the preset was already serving.
  expect(read(hostConfigPath(yes.deps))).toEqual({ plugins: [...PRESET, "power"] });
  expect(await managePlugin("enable", "vault", headless.deps, { catalog, yes: true })).toBe(0);
});

test("every official plugin with defaults can be enabled by name without settings", async () => {
  const k = kit();
  // secrets has no defaults: it is configured by hand.
  const named = OFFICIAL_PLUGINS.filter(name => !officialPlugins[name].requiresSettings);
  expect(named).not.toContain("secrets");
  for (const name of named) expect(await managePlugin("enable", name, k.deps, { yes: true })).toBe(0);
  expect(read(hostConfigPath(k.deps)).plugins.toSorted()).toEqual([...named].sort());
});

test("init --plugins writes exactly that set, after consent", async () => {
  expect(parsePluginList("read-only", catalog)).toEqual(PRESET);
  expect(parsePluginList("none", catalog)).toEqual([]);
  expect(parsePluginList("disk, power,disk", catalog)).toEqual(["disk", "power"]);
  expect(() => parsePluginList("nope", catalog)).toThrow("unknown plugin");
  expect(() => parsePluginList(",", catalog)).toThrow("--plugins needs");

  const k = kit();
  await expect(initHostSetup(k.deps, "power", { catalog, dryRun: false })).rejects.toThrow("pass --yes");
  const dry = await initHostSetup(k.deps, "power", { catalog, dryRun: true });
  expect(dry?.plan).toContain("Set hx host plugins to power");
  const setup = await initHostSetup(k.deps, "disk,power", { catalog, dryRun: false, yes: true });
  expect(existsSync(hostConfigPath(k.deps))).toBe(false); // written only once init gets that far
  expect(await setup!.run()).toBe(0);
  expect(read(hostConfigPath(k.deps))).toEqual({ plugins: ["disk", "power"] });
  await expect(initHostSetup({ ...k.deps, platform: "win32" }, "disk", { dryRun: false })).rejects.toThrow("Linux and macOS");
});

test("init offers the read-only preset once, and only on a terminal", async () => {
  const headless = kit();
  expect(await initHostSetup(headless.deps, undefined, { dryRun: false })).toBeUndefined();

  const no = kit({ tty: true, answers: ["n"] });
  expect(await (await initHostSetup(no.deps, undefined, { dryRun: false }))!.run()).toBe(0);
  expect(existsSync(hostConfigPath(no.deps))).toBe(false);

  const yes = kit({ tty: true, answers: [""] });
  expect(await (await initHostSetup(yes.deps, undefined, { dryRun: false }))!.run()).toBe(0);
  expect(read(hostConfigPath(yes.deps))).toEqual({ plugins: PRESET });
  expect(await initHostSetup(yes.deps, undefined, { dryRun: false })).toBeUndefined();
});

test("hx init parses --plugins before doing anything", async () => {
  const k = kit();
  await expect(publicMain(["init", "--plugins", "nope", "--dry-run"], k.deps)).rejects.toThrow("unknown plugin");
  await expect(publicMain(["init", "--plugins"], k.deps)).rejects.toThrow("usage: hx init");
  await expect(publicMain(["init", "--yes"], k.deps)).rejects.toThrow("usage: hx init");
  expect(await publicMain(["init", "--name", "garden", "--plugins=read-only", "--dry-run"], k.deps)).toBe(0);
  expect(k.out()).toContain("Set hx host plugins to disk");
  expect(k.spawned).toEqual([]);
});

test("plugin show: risk, state, settings and every command with its flags, from this build", async () => {
  const k = kit();
  expect(await publicMain(["plugin", "show", "svc"], k.deps)).toBe(0);
  const text = k.out();
  expect(text).toStartWith(`svc (mutating): ${officialPlugins.svc.summary}\n`);
  expect(text).toContain("on this device's host: disabled\n");
  expect(text).toContain("enable: hx plugin enable svc");
  expect(text).toMatch(/^ {2}units {2}units start, stop and restart may change/m);
  for (const p of officialPlugins.svc.procedures()) expect(text).toContain(`hx svc ${p.action}  ${p.summary}`);
  expect(text).toContain("--unit     string (required)");

  const json = async (args: string[]) => {
    const out: string[] = [];
    expect(await publicMain(args, { ...k.deps, out: s => out.push(s) })).toBe(0);
    return JSON.parse(out.join(""));
  };
  const disk = await json(["plugin", "show", "disk", "--json"]);
  expect(disk).toMatchObject({ plugin: "disk", risk: "read-only", enabled: true, enable: "hx plugin enable disk", settings: {} });
  expect(disk.commands.map((c: { action: string }) => c.action)).toEqual(officialPlugins.disk.procedures().map(p => p.action));
  const secrets = await json(["plugin", "show", "secrets", "--json"]);
  expect(secrets.enable).toContain("has no defaults");
  expect(Object.keys(secrets.settings)).toEqual(expect.arrayContaining(["repo", "remote", "branch", "files", "ageKeyFile"]));
  expect(secrets.commands.find((c: { action: string }) => c.action === "set").flags).toContainEqual(expect.objectContaining({ name: "value", secret: true }));

  await expect(publicMain(["plugin", "show", "nope"], k.deps)).rejects.toThrow(/unknown plugin "nope"; official plugins: /);
  await expect(publicMain(["plugin", "show"], k.deps)).rejects.toThrow(/usage: hx plugin show <name>/);
  await expect(publicMain(["@lab", "plugin", "show", "disk"], k.deps)).rejects.toThrow(/usage: hx plugin show <name>/);
});

test("every plugin that refuses until configured says which settings it needs", () => {
  for (const name of OFFICIAL_PLUGINS) {
    const plugin = officialPlugins[name];
    if (plugin.requiresSettings || /allowlist|allowed|named in this host/.test(plugin.summary)) expect(Object.keys(plugin.settings ?? {}).length).toBeGreaterThan(0);
  }
});

test("help says where the host config lives, what it holds and how to discover plugins", async () => {
  const k = kit();
  expect(await publicMain(["help", "host"], k.deps)).toBe(0);
  const host = k.out();
  expect(host).toContain(hostConfigPath(k.deps));
  expect(host).toContain(SYSTEM_HOST_CONFIG);
  expect(host).toContain("@hx-exec/sdk");
  expect(host).toContain("hx plugin show <name>");
  expect(await publicMain(["host", "install", "--help"], k.deps)).toBe(0);
  expect(k.out()).toBe(host + host); // out() accumulates: the same help twice
  expect(await publicMain(["plugin", "--help"], k.deps)).toBe(0);
  expect(k.out()).toContain("hx plugin show <name>");
  expect(await publicMain([], k.deps)).toBe(0);
  expect(k.out()).toContain("more: hx help <command> | hx <plugin> <action> --help | hx plugin show <name>");
});

/** A machine whose hx-host boot service reads `config`; `restart` is systemctl's exit code. */
function served(config: string | undefined, o: { restart?: number; enabled?: boolean } = {}) {
  return kit({
    exec: argv => argv[1] === "is-enabled" ? { code: o.enabled === false ? 1 : 0, stdout: "", stderr: "" }
      : argv[1] === "cat" ? { code: 0, stdout: `[Service]\nExecStart=/usr/local/bin/hx host${config ? ` --config "${config}"` : ""}\n`, stderr: "" } : undefined,
    spawn: () => o.restart ?? 0,
  });
}
const RESTART = ["sudo", "systemctl", "restart", "hx-host"];

test("--restart changes the file the boot service reads and restarts it, again on a rerun", async () => {
  const dir = kit().home;
  const path = join(dir, "my etc", "host.json");
  write(path, { plugins: ["disk"] });
  const k = served(path);
  expect(await publicMain(["plugin", "disable", "disk", "--restart"], k.deps)).toBe(0);
  expect(read(path)).toEqual({ plugins: [] });
  expect(k.spawned).toEqual([RESTART]);
  expect(k.out()).toContain("restarted hx-host");
  expect(await publicMain(["plugin", "disable", "disk", "--restart"], k.deps)).toBe(0);
  expect(k.spawned).toEqual([RESTART, RESTART]);
});

test("--restart refuses a file the service does not read, and reports a failed restart", async () => {
  const dir = kit().home;
  const path = join(dir, "host.json");
  write(path, { plugins: ["disk"] });
  const other = join(dir, "other.json");
  write(other, { plugins: ["disk"] });
  const k = served(path);
  await expect(publicMain(["plugin", "disable", "disk", "--restart", "--config", other], k.deps)).rejects.toThrow(`the hx-host service reads ${path}, not ${other}; nothing changed`);
  expect(read(other)).toEqual({ plugins: ["disk"] });
  const failing = served(path, { restart: 1 });
  expect(await publicMain(["plugin", "disable", "disk", "--restart"], failing.deps)).toBe(1);
  expect(failing.err()).toContain("could not restart hx-host");
});

test("--restart without a boot service edits your config and says how to apply it", async () => {
  const k = served(undefined, { enabled: false });
  expect(await publicMain(["plugin", "disable", "disk", "--restart"], k.deps)).toBe(0);
  expect(read(hostConfigPath(k.deps))).toEqual({ plugins: REST });
  expect(k.out()).toContain("Not restarted.");
  expect(k.spawned).toEqual([]);
});
