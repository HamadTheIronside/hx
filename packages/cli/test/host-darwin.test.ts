// hx host on macOS: which plugins the platform runs, the tailscale CLI as the identity port, the mount table, and
// the launchd agent that `hx host install` loads.
import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { enablePlugins } from "../src/host/config.ts";
import type { HostFetch, HostIO } from "../src/host/core.ts";
import { hostService, serviceOptions } from "../src/host/host-service.ts";
import { AGENT_MARKER, agentPlist, parseAgent, parsePrint, type AgentIO } from "../src/host/launchd.ts";
import { cliLocalApi, macTailscaleCli, MAC_APP_CLI, type CommandRun } from "../src/host/localapi.ts";
import { disabledRoutes, officialPlugins, readOnlyPreset, unsupportedOn } from "../src/host/plugins.ts";
import { OFFICIAL_PLUGINS } from "../src/plugin-names.ts";
import { publicHostCommand } from "../src/host/public-host.ts";
import { installedPlugins } from "../src/plugin-list.ts";
import { darwinMounts } from "../plugins/disk/io.ts";
import { darwinPhysicalDisks, parsePlist } from "../plugins/disk/darwin.ts";
import { operatorIdentity, parseDscl } from "../src/host/operator-exec.ts";
import { groupFilesystems, parseMounts } from "../plugins/disk/index.ts";
import type { Deps } from "../src/types.ts";
import { makeKit, type Kit, type KitOpts } from "./helpers.ts";

const kits: Kit[] = [];
afterEach(() => { kits.splice(0).forEach(k => k.cleanup()); });
const kit = (o: KitOpts = {}) => { const k = makeKit({ platform: "darwin", ...o }); kits.push(k); return k; };

test("every official plugin has a macOS backend; the per-platform gate still holds a plugin that needs Linux", () => {
  expect(readOnlyPreset(undefined, "darwin")).toEqual(readOnlyPreset(undefined, "linux"));
  for (const name of OFFICIAL_PLUGINS) expect(unsupportedOn(name, "darwin")).toBeUndefined();
  const catalog = { ...officialPlugins, logs: { ...officialPlugins.logs, linuxOnly: "it reads the systemd journal" } };
  expect(readOnlyPreset(catalog, "darwin")).toEqual(["disk", "specs", "gpu", "health"]);
  expect(unsupportedOn("logs", "darwin", catalog)).toBe('plugin "logs" runs on Linux only (it reads the systemd journal)');
  expect(unsupportedOn("logs", "linux", catalog)).toBeUndefined();
  expect(() => enablePlugins([], new Map(), ["logs"], { platform: "darwin", catalog })).toThrow('plugin "logs" runs on Linux only (it reads the systemd journal); remove it from "plugins"');
  expect(disabledRoutes(["disk"], catalog, "darwin").get("GET /logs")).toContain("runs on Linux only");
  expect(disabledRoutes(["disk"], catalog, "linux").get("GET /logs")).toContain("hx plugin enable logs");
  const rows = installedPlugins({ version: "t", platform: "darwin" }, false, ["disk"]);
  expect(rows.every(r => r.unsupported === undefined)).toBe(true);
});

test("the tailscale CLI answers status and whois with the LocalAPI's JSON", async () => {
  const calls: string[][] = [];
  const answers: Record<string, Awaited<ReturnType<CommandRun>>> = {
    status: { code: 0, stdout: JSON.stringify({ BackendState: "Running", Self: { UserID: 1, TailscaleIPs: ["100.64.0.9"] }, User: { 1: { LoginName: "me@x" } } }), stderr: "" },
    "100.64.0.2:1": { code: 0, stdout: JSON.stringify({ Node: { Name: "a" }, UserProfile: { LoginName: "me@x" } }), stderr: "" },
    "100.64.0.3:1": { code: 1, stdout: "", stderr: "peer not found\n" },
    "100.64.0.4:1": { code: 1, stdout: "", stderr: "Failed to connect to local Tailscale daemon\n" },
  };
  const api = cliLocalApi("/ts", async argv => (calls.push(argv), answers[argv[1] === "status" ? "status" : argv.at(-1)!]!));
  expect((await api.status())?.Self?.TailscaleIPs).toEqual(["100.64.0.9"]);
  expect(calls[0]).toEqual(["/ts", "status", "--json", "--peers=false"]);
  expect(await api.whois("100.64.0.2:1")).toEqual({ status: 200, body: { Node: { Name: "a" }, UserProfile: { LoginName: "me@x" } } });
  expect(calls[1]).toEqual(["/ts", "whois", "--json", "100.64.0.2:1"]);
  expect((await api.whois("100.64.0.3:1")).status).toBe(404);
  expect((await api.whois("100.64.0.4:1")).status).toBe(0);
  const down = cliLocalApi("/ts", async () => ({ code: 127, stdout: "", stderr: "" }));
  expect(await down.status()).toBeUndefined();
  // launchd's PATH has no Homebrew: its prefixes are searched, then the app's own binary.
  const seen: string[] = [];
  expect(macTailscaleCli((_, path) => (seen.push(path), null), "/usr/bin:/bin")).toBe(MAC_APP_CLI);
  expect(seen).toEqual(["/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin"]);
  expect(macTailscaleCli((_, path) => path.includes("/opt/homebrew/bin") ? "/opt/homebrew/bin/tailscale" : null)).toBe("/opt/homebrew/bin/tailscale");
});

test("macOS mount output becomes storage rows: system volumes, devfs and autofs are left out", () => {
  const text = [
    "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
    "devfs on /dev (devfs, local, nobrowse)",
    "/dev/disk3s6 on /System/Volumes/VM (apfs, local, noexec, journaled, noatime, nobrowse)",
    "/dev/disk3s2 on /System/Volumes/Preboot (apfs, local, journaled, nobrowse)",
    "/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)",
    "map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)",
    "/dev/disk5s1 on /Volumes/My Disk (apfs, local, nodev, nosuid, journaled, noowners)",
    "//me@nas/share on /Volumes/share (smbfs, nodev, nosuid, mounted by me)",
    "garbage line",
  ].join("\n");
  const groups = groupFilesystems(parseMounts(darwinMounts(text)).map(row => ({
    ...row, sizeBytes: 100, usedBytes: 20, availBytes: 80, usePct: 20,
  })), false);
  expect(groups.filter(g => g.fstype === "apfs").map(g => g.sharedFrom))
    .toEqual(["APFS container disk3", "APFS container disk3", "APFS container disk5"]);
  expect(parseMounts(darwinMounts(text))).toEqual([
    { device: "/dev/disk3s1s1", mount: "/", fstype: "apfs" },
    { device: "/dev/disk3s5", mount: "/System/Volumes/Data", fstype: "apfs" },
    { device: "/dev/disk5s1", mount: "/Volumes/My Disk", fstype: "apfs" },
    { device: "//me@nas/share", mount: "/Volumes/share", fstype: "smbfs" },
  ]);
});

/** A login session with launchd: the plist files, what is loaded, and every command run. */
function session(o: { uid?: string; running?: boolean } = {}) {
  const files = new Map<string, string>();
  const loaded = new Set<string>();
  const runs: string[][] = [];
  const uid = o.uid ?? "501";
  const exec = (argv: string[]) => {
    runs.push(argv);
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    const [cmd, a, b] = argv;
    if (cmd === "id" && a === "-un") return ok("me");
    if (cmd === "id" && a === "-u") return ok(`${uid}\n`);
    if (cmd === "sh" && a === "-c") {
      const m = /^mkdir -p '?[^' ]+'? && printf %s '([\s\S]*)' > '?([^' ]+)\.new'? && mv/.exec(b!);
      if (!m) throw new Error(`unexpected shell: ${b}`);
      return (files.set(m[2]!, m[1]!.replace(/'\\''/g, "'")), ok());
    }
    if (cmd === "rm") return (files.delete(argv.at(-1)!), ok());
    if (cmd === "launchctl") {
      if (a === "bootstrap") return (loaded.add(`${b}/${argv[3]!.split("/").pop()!.replace(".plist", "")}`), ok());
      if (a === "bootout") return loaded.delete(b!) ? ok() : { code: 3, stdout: "", stderr: "No such process" };
      if (a === "print") return loaded.has(b!) ? ok(`${b} = {\n\tstate = ${o.running === false ? "not running" : "running"}\n\tpid = 4242\n}\n`) : { code: 113, stdout: "", stderr: "Could not find service" };
      if (a === "kickstart") return loaded.has(argv.at(-1)!) ? ok() : { code: 3, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected command: ${argv.join(" ")}`);
  };
  const io: AgentIO = { read: async path => files.get(path) };
  return { files, loaded, runs, exec, io, target: `gui/${uid}/hx-host` };
}

function run(s: ReturnType<typeof session>, args: string[], over: Partial<Deps> = {}) {
  const k = kit({ execPath: "/Users/me/.local/bin/hx", exec: s.exec });
  const checked: (string | undefined)[] = [];
  // One login across runs: the fake launchd session keeps files by path under this home.
  const done = hostService({ ...k.deps, homedir: "/Users/me", ...over }, serviceOptions(args), async config => void checked.push(config), undefined, s.io);
  return { k, checked, done, plist: "/Users/me/Library/LaunchAgents/hx-host.plist", log: "/Users/me/Library/Logs/hx-host.log" };
}

test("install loads a launchd agent of your login; status, kickstart and uninstall follow it", async () => {
  const s = session();
  const { k, checked, done, plist, log } = run(s, ["install", "--config", "/Users/me/.config/hx/host.json"]);
  expect(await done).toBe(0);
  expect(checked).toEqual(["/Users/me/.config/hx/host.json"]);
  const text = s.files.get(plist)!;
  expect(parseAgent(text)).toEqual({ ours: true, args: ["/Users/me/.local/bin/hx", "host", "--config", "/Users/me/.config/hx/host.json"],
    program: "/Users/me/.local/bin/hx", config: "/Users/me/.config/hx/host.json" });
  for (const line of ["<key>RunAtLoad</key>\n  <true/>", "<key>SuccessfulExit</key>\n    <false/>", `<string>${log}</string>`]) expect(text).toContain(line);
  expect(s.runs.filter(r => r[0] === "launchctl").map(r => r.slice(0, 2).join(" "))).toEqual(["launchctl bootstrap", "launchctl kickstart", "launchctl print"]);
  expect(s.loaded.has(s.target)).toBe(true);
  expect(k.out()).toContain("hx-host enabled, active");

  const status = run(s, ["status", "--json"]);
  expect(await status.done).toBe(0);
  expect(JSON.parse(status.k.out())).toMatchObject({ installed: true, managed: true, enabled: "enabled", active: "active", autoUpdate: false });

  // A reinstall replaces the loaded agent; uninstall boots it out and removes the plist, keeping the log.
  const again = run(s, ["install"]);
  expect(await again.done).toBe(0);
  expect(parseAgent(s.files.get(plist)!).config).toBeUndefined();
  const gone = run(s, ["uninstall"]);
  expect(await gone.done).toBe(0);
  expect(s.files.has(plist)).toBe(false);
  expect(s.loaded.size).toBe(0);
  expect(gone.k.out()).toContain("Removed hx-host and its update schedule");
  const after = run(s, ["status"]);
  expect(await after.done).toBe(3);
  expect(after.k.out()).toContain("not installed");
});

test("the login owns an hourly signed updater that can be idle, reinstalled and removed", async () => {
  const s = session();
  const args = ["install", "--user", "me", "--auto-update"];
  const dry = run(s, [...args, "--dry-run"]);
  expect(await dry.done).toBe(0);
  expect(dry.k.out()).toContain("me (confirmed)");
  expect(dry.k.out()).toContain("enable automatic signed updates (hourly)");
  expect(s.files.size + s.loaded.size).toBe(0);
  const install = run(s, args, { env: { HX_CONFIG: "/cfg/client.json" } });
  expect(await install.done).toBe(0);
  const path = install.plist.replace(".plist", "-update.plist");
  const text = s.files.get(path)!;
  expect(parseAgent(text).args).toEqual(["/Users/me/.local/bin/hx", "__auto-update", "--timer"]);
  expect(text).toContain("<integer>3600</integer>");
  expect(text).toContain("/cfg/client.json");
  expect(text).not.toContain("KeepAlive");
  expect(text).not.toContain("RunAtLoad");
  expect(await run(s, args).done).toBe(0);
  const status = run(s, ["status", "--json"]);
  expect(await status.done).toBe(0);
  expect(JSON.parse(status.k.out()).autoUpdate).toBe(true);
  s.loaded.delete(s.target + "-update");
  const idle = run(s, ["status"]);
  expect(await idle.done).toBe(0);
  expect(idle.k.out()).toContain("manual (hx update)");
  expect(await run(s, ["uninstall", "--purge"]).done).toBe(0);
  expect(s.files.size + s.loaded.size).toBe(0);
  expect(s.runs).toContainEqual(["rm", "-f", install.log.replace(".log", "-update.log")]);
});

test("a foreign updater is never replaced or removed", async () => {
  const s = session();
  const host = run(s, ["install"]);
  await host.done;
  const path = host.plist.replace(".plist", "-update.plist");
  s.files.set(path, "foreign");
  await expect(run(s, ["install", "--auto-update"]).done).rejects.toThrow("not managed");
  expect(s.loaded.has(s.target)).toBe(true);
  await run(s, ["uninstall"]).done;
  expect(s.files.get(path)).toBe("foreign");
});

test("install --dry-run changes nothing; root, another account, fleet updates and a foreign plist are refused", async () => {
  const s = session();
  const dry = run(s, ["install", "--dry-run"], { env: { XDG_CONFIG_HOME: "/cfg" } });
  expect(await dry.done).toBe(0);
  expect(s.files.size + s.loaded.size).toBe(0);
  expect(dry.k.out()).toContain("/cfg/hx/host.json");
  expect(dry.k.out()).not.toContain("launchctl");
  await expect(run(s, ["install"], { isRoot: true }).done).rejects.toThrow("without sudo");
  await expect(run(s, ["install", "--user", "hx"]).done).rejects.toThrow("--user: on macOS");
  await expect(run(s, ["install", "--auto-update"], { launcher: "/bin/hx" }).done).rejects.toThrow("fleet hx install");
  const foreign = run(s, ["status"]);
  s.files.set(foreign.plist, "<plist>someone else's</plist>");
  await expect(run(s, ["install"]).done).rejects.toThrow("was not written by hx host install");
  await expect(run(s, ["uninstall"]).done).rejects.toThrow("not removing it");
  expect(parsePrint(0, "\tstate = running\n\tpid = 7\n")).toEqual({ loaded: true, running: true, pid: 7, state: "running" });
  expect(parsePrint(113, "")).toEqual({ loaded: false, running: false });
  expect(parsePrint(0, "\tstate = xpcproxy\n\tpid = 8\n")).toEqual({ loaded: true, running: true, pid: 8, state: "xpcproxy" });
  expect(parsePrint(0, "\tstate = spawn scheduled\n")).toEqual({ loaded: true, running: false, state: "spawn scheduled" });
  expect(agentPlist({ command: ["/a&b"], log: "/l", env: {} })).toContain("<string>/a&amp;b</string>");
  expect(agentPlist({ command: ["/hx"], log: "/l", env: {} })).toContain(AGENT_MARKER);
});

test("a macOS host serves the read-only preset and takes every official plugin", async () => {
  const k = kit();
  const stop = new AbortController();
  const listening = Promise.withResolvers<HostFetch>();
  const io: HostIO = {
    now: () => 1, log: () => {},
    localapi: {
      status: async () => ({ BackendState: "Running", Self: { HostName: "kazumi", DNSName: "kazumi.t.ts.net.", UserID: 1, TailscaleIPs: ["100.64.0.7"] }, User: { 1: { LoginName: "me@x" } } }),
      whois: async () => ({ status: 200, body: { Node: { Name: "pc" }, UserProfile: { LoginName: "me@x" } } }),
    },
    serve({ port, fetch }) { listening.resolve(fetch); return { port, stop: () => {} }; },
    sleep: (_, signal) => new Promise(done => signal.aborted ? done() : signal.addEventListener("abort", () => done(), { once: true })),
  };
  const deps = { ...k.deps, version: "t", env: {}, signal: stop.signal };
  const done = publicHostCommand(deps, { check: false }, io);
  const handler = await listening.promise;
  const get = (path: string) => handler(new Request(`http://100.64.0.7:7710${path}`, { headers: { host: "100.64.0.7:7710" } }), { requestIP: () => ({ address: "100.64.0.2", port: 1 }) });
  try {
    const known = await (await get("/.well-known/hx")).json() as { plugins: { name: string; enabled: boolean }[] };
    expect(known.plugins.filter(p => p.enabled).map(p => p.name).sort()).toEqual([...readOnlyPreset(undefined, "linux")].sort());
    const off = await get("/svc");
    expect(off.status).toBe(404);
    expect((await off.json() as { hint: string }).hint).toContain("hx plugin enable svc");
  } finally {
    stop.abort();
    await done;
  }
  const config = join(k.home, "host.json");
  writeFileSync(config, JSON.stringify({ plugins: ["disk", "logs", "svc", "jobs", "power"] }));
  expect(await publicHostCommand(deps, { config, check: true })).toBe(0);
  await expect(publicHostCommand({ ...deps, platform: "win32" }, { check: true })).rejects.toThrow("hx host runs on Linux and macOS");
});

const plist = (body: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${body}
</plist>
`;

test("diskutil property lists become physical disks with the volumes they hold", async () => {
  const physical = plist(`<dict>
	<key>AllDisks</key><array><string>disk0</string><string>disk0s1</string><string>disk0s2</string></array>
	<key>WholeDisks</key><array><string>disk0</string></array>
</dict>`);
  const all = plist(`<dict>
	<key>AllDisksAndPartitions</key>
	<array>
		<dict>
			<key>Content</key><string>GUID_partition_scheme</string>
			<key>DeviceIdentifier</key><string>disk0</string>
			<key>OSInternal</key><false/>
			<key>Partitions</key>
			<array>
				<dict><key>Content</key><string>Apple_APFS_ISC</string><key>DeviceIdentifier</key><string>disk0s1</string><key>Size</key><integer>524288000</integer></dict>
				<dict><key>Content</key><string>Apple_APFS</string><key>DeviceIdentifier</key><string>disk0s2</string><key>Size</key><integer>994662584320</integer></dict>
			</array>
			<key>Size</key><integer>1000555581440</integer>
		</dict>
		<dict>
			<key>APFSPhysicalStores</key><array><dict><key>DeviceIdentifier</key><string>disk0s2</string></dict></array>
			<key>APFSVolumes</key>
			<array>
				<dict><key>DeviceIdentifier</key><string>disk3s1</string><key>MountPoint</key><string>/</string><key>VolumeName</key><string>Macintosh HD</string></dict>
				<dict><key>DeviceIdentifier</key><string>disk3s5</string><key>MountPoint</key><string>/System/Volumes/Data</string></dict>
				<dict><key>DeviceIdentifier</key><string>disk3s4</string><key>VolumeName</key><string>Recovery</string></dict>
			</array>
			<key>DeviceIdentifier</key><string>disk3</string>
			<key>Content</key><string>EF57347C-0000-11AA-AA11-00306543ECAC</string>
		</dict>
	</array>
</dict>`);
  const info = plist(`<dict>
	<key>BusProtocol</key><string>Apple Fabric</string>
	<key>DeviceIdentifier</key><string>disk0</string>
	<key>MediaName</key><string>APPLE SSD AP1024R</string>
	<key>SMARTStatus</key><string>Verified</string>
	<key>SolidState</key><true/>
	<key>TotalSize</key><integer>1000555581440</integer>
	<key>VirtualOrPhysical</key><string>Physical</string>
</dict>`);
  const runs: string[][] = [];
  const found = await darwinPhysicalDisks(async argv => (runs.push(argv), argv[1] === "info" ? info : argv.includes("physical") ? physical : all));
  expect(found).toEqual({ warnings: [], physicalDisks: [{ device: "/dev/disk0", model: "APPLE SSD AP1024R", sizeBytes: 1000555581440,
    transport: "apple fabric", type: "NVMe", smartHealth: "PASSED", uses: ["mounted at /", "mounted at /System/Volumes/Data"] }] });
  expect(runs.find(r => r[1] === "info")).toEqual(["/usr/sbin/diskutil", "info", "-plist", "disk0"]);
  expect(await darwinPhysicalDisks(async () => undefined)).toEqual({ physicalDisks: [], warnings: ["Physical disk inventory unavailable (diskutil)."] });
  expect(parsePlist(plist("<dict><key>a&amp;b</key><array/><key>n</key><real>1.5</real><key>e</key><string/></dict>"))).toEqual({ "a&b": [], n: 1.5, e: "" });
  expect(() => parsePlist("<plist><dict><key>x</key></dict></plist>")).toThrow();
});

test("the operator account on macOS comes from Directory Services and must be the agent's own", () => {
  const account = parseDscl("NFSHomeDirectory: /Users/me\nPrimaryGroupID: 20\nUniqueID: 501\n");
  expect(account).toEqual({ uid: 501, gid: 20, home: "/Users/me" });
  expect(parseDscl("UniqueID: 501\n")).toBeUndefined();
  const me = { user: "me", home: "/Users/me" };
  expect(operatorIdentity(me, account, 501, "darwin")).toBeUndefined();
  expect(() => operatorIdentity(me, account, 0, "darwin")).toThrow("on macOS hx host must run as me");
});
