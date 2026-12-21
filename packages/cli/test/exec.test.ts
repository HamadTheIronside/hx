import { expect, test } from "bun:test";
import { testHost } from "@hx-exec/sdk";
import { execPlugin, execSettings, type ExecChild, type ExecDeps, type ExecExit } from "../plugins/exec/index.ts";
import { realExecDeps } from "../plugins/exec/io.ts";
import { createCoreApp } from "../src/host/core.ts";
import { runCaptured, runOnPeers, runRoute } from "../src/remote.ts";
import { parseTailscaleStatus } from "../src/tailnet-inventory.ts";
import type { Peer } from "../src/types.ts";
import { makeKit, tsStatus } from "./helpers.ts";

const encoder = new TextEncoder();
async function* chunks(...parts: string[]) { for (const part of parts) yield encoder.encode(part); }

/** A child that writes `out`/`err` and exits with `exit`, or waits for a kill when `exit` is "hang". */
function fakeChild(out: string[], err: string[], exit: ExecExit | "hang") {
  const kills: string[] = [];
  let finish: (e: ExecExit) => void = () => {};
  const exited = exit === "hang" ? new Promise<ExecExit>(resolve => { finish = resolve; }) : Promise.resolve(exit);
  const child: ExecChild = {
    stdout: chunks(...out), stderr: chunks(...err), exited,
    kill(signal) { kills.push(signal); if (signal === "SIGKILL" || exit === "hang") finish({ code: null, signal }); },
  };
  return { child, kills };
}

function fakeDeps(child: () => ExecChild, over: Partial<ExecDeps> = {}) {
  const syslog: Record<string, unknown>[] = [];
  const timers: (() => void)[] = [];
  const spawned: string[] = [];
  const deps: ExecDeps = {
    account: () => ({ user: "casey", shell: "/bin/zsh", home: "/Users/casey" }),
    spawn: async (command) => { spawned.push(command); return child(); },
    syslog: async (record) => void syslog.push(record),
    now: () => 1_000,
    session: () => "s-1",
    every: () => () => {},
    after: (_ms, fn) => { timers.push(fn); return () => {}; },
    ...over,
  };
  return { deps, syslog, timers, spawned };
}

const events = (text: string) => text.trim().split("\n\n").filter(block => !block.startsWith(":")).map(block => {
  const [name, data] = block.split("\n");
  return { event: name!.slice("event: ".length), data: JSON.parse(data!.slice("data: ".length)) };
});
const decoded = (list: ReturnType<typeof events>, name: string) =>
  list.filter(e => e.event === name).map(e => Buffer.from(e.data.data, "base64").toString()).join("");

test("exec.run audits first, runs the quoted argv in the account's shell and streams output and the exit status", async () => {
  const { deps, syslog, spawned } = fakeDeps(() => fakeChild(["hello\n"], ["warn\n"], { code: 3, signal: null }).child);
  const host = testHost(execPlugin(deps));
  const reply = await host.post("/exec", { confirm: true, argv: ["printf", "%s\n", "it's"] });
  expect(reply.status).toBe(200);
  const list = events(reply.body as string);
  expect(list[0]).toEqual({ event: "start", data: { user: "casey", shell: "/bin/zsh" } });
  expect(decoded(list, "stdout")).toBe("hello\n");
  expect(decoded(list, "stderr")).toBe("warn\n");
  expect(list.at(-1)).toEqual({ event: "exit", data: { status: 3, code: 3, signal: null, timedOut: false } });
  expect(spawned).toEqual([`printf '%s\n' 'it'\\''s'`]);
  expect(syslog[0]).toMatchObject({ procedure: "exec.run", event: "start", session: "s-1", caller: "owner@example.com", client: "laptop",
    user: "casey", command: `printf '%s\n' 'it'\\''s'`, timeoutSeconds: 3600 });
  expect(syslog[1]).toMatchObject({ event: "end", session: "s-1", status: 3, timedOut: false, disconnected: false });
  expect(host.audit.map(row => row.outcome)).toEqual(["started", "finished"]);
});

test("exec.run refuses without confirm, a fresh owner check or an audit record, and runs nothing", async () => {
  const { deps, spawned } = fakeDeps(() => fakeChild([], [], { code: 0, signal: null }).child);
  expect((await testHost(execPlugin(deps)).post("/exec", { argv: ["true"] })).status).toBe(409);
  // A host that did not check the owner with a fresh whois passes no caller.
  const unchecked = execPlugin(deps)[0]!;
  const refused = await unchecked.handler({ url: new URL("http://host/exec"), request: new Request("http://host/exec", { method: "POST", body: "{}" }),
    node: "test", peer: "100.64.0.1", otherWrites: () => 0, audit: async () => {} }) as Response;
  expect(refused.status).toBe(403);
  const broken = fakeDeps(() => fakeChild([], [], { code: 0, signal: null }).child, { syslog: async () => { throw new Error("no syslog"); } });
  const reply = await testHost(execPlugin(broken.deps)).post("/exec", { confirm: true, argv: ["true"] });
  expect(reply).toMatchObject({ status: 503, body: { error: "Could not write the exec audit record; nothing was run" } });
  expect(broken.spawned).toEqual([]);
  expect((await testHost(execPlugin(deps), { audit: false }).post("/exec", { confirm: true, argv: ["true"] })).status).toBe(503);
  expect(spawned).toEqual([]);
});

test("the time limit ends the process group: TERM, then KILL after the grace period", async () => {
  const fake = fakeChild([], [], "hang");
  fake.child.kill = (signal) => { fake.kills.push(signal); if (signal === "SIGKILL") resolveExit({ code: null, signal: "SIGKILL" }); };
  let resolveExit: (e: ExecExit) => void = () => {};
  fake.child.exited = new Promise(resolve => { resolveExit = resolve; });
  const { deps, timers, syslog } = fakeDeps(() => fake.child);
  const response = await testHost(execPlugin(deps, { maxSeconds: 5 })).fetch(new Request("http://host/exec", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirm: true, argv: ["sleep", "60"], timeoutSeconds: 99 }) }));
  const text = response.text();
  expect(syslog[0]).toMatchObject({ timeoutSeconds: 5 });
  timers[0]!(); // the time limit
  expect(fake.kills).toEqual(["SIGTERM"]);
  timers[1]!(); // the grace period
  expect(fake.kills).toEqual(["SIGTERM", "SIGKILL"]);
  expect(events(await text).at(-1)).toEqual({ event: "exit", data: { status: 137, code: null, signal: "SIGKILL", timedOut: true } });
});

test("a dropped caller ends the command", async () => {
  const fake = fakeChild([], [], "hang");
  const { deps, syslog } = fakeDeps(() => fake.child);
  const abort = new AbortController();
  const response = await testHost(execPlugin(deps)).fetch(new Request("http://host/exec", { method: "POST", signal: abort.signal,
    headers: { "content-type": "application/json" }, body: JSON.stringify({ confirm: true, argv: ["sleep", "60"] }) }));
  const reader = response.body!.getReader();
  await reader.read();
  abort.abort();
  await reader.cancel();
  await fake.child.exited;
  await Bun.sleep(0);
  expect(fake.kills[0]).toBe("SIGTERM");
  expect(syslog.at(-1)).toMatchObject({ event: "end", disconnected: true });
});

test("settings: maxSeconds only, 1 to 86400", () => {
  expect(execSettings(undefined)).toEqual({ maxSeconds: 3600 });
  expect(execSettings({ maxSeconds: 60 })).toEqual({ maxSeconds: 60 });
  expect(() => execSettings({ maxSeconds: 0 })).toThrow("maxSeconds");
  expect(() => execSettings({ user: "root" })).toThrow('unknown key "user"');
});

test("real processes: output, exit status, and a time limit that kills background children too", async () => {
  const real = { ...realExecDeps(), syslog: async () => {}, account: () => ({ user: "test", shell: "/bin/sh", home: process.cwd() }) };
  const host = testHost(execPlugin(real, { maxSeconds: 1 }));
  const done = events((await host.post("/exec", { confirm: true, argv: ["sh", "-c", "echo out; echo err >&2; exit 4"] })).body as string);
  expect(decoded(done, "stdout")).toBe("out\n");
  expect(decoded(done, "stderr")).toBe("err\n");
  expect(done.at(-1)!.data).toMatchObject({ status: 4 });
  // A unique duration marks the background child, which must not outlive the time limit.
  const background = `sleep 29.${process.pid}`;
  const hung = events((await host.post("/exec", { confirm: true, argv: ["sh", "-c", `${background} & sleep 31; true`] })).body as string);
  expect(hung.at(-1)!.data).toMatchObject({ status: 143, signal: "SIGTERM", timedOut: true });
  await Bun.sleep(100);
  expect(Bun.spawnSync(["pgrep", "-f", background]).stdout.toString()).toBe("");
}, 10_000);

// ---- the client: transport per node ---------------------------------------------------------------------------

const STATUS = tsStatus([{ name: "lab", self: true, ip: "100.64.0.1" }, { name: "pve", ip: "100.64.0.2" },
  { name: "mac", ip: "100.64.0.3", tailscaleSsh: false }]);
const [, pve, mac] = parseTailscaleStatus(STATUS).peers as [Peer, Peer, Peer];
/** A status source that never reports SSH host keys, like a shim built from `tailscale status` text. */
const SHIM_STATUS = JSON.parse(JSON.stringify(STATUS, (key, value) => key === "sshHostKeys" ? undefined : value));
const [, shimPve, shimMac] = parseTailscaleStatus(SHIM_STATUS).peers as [Peer, Peer, Peer];

/** A client whose hx host on "mac" serves exec (on, off, or not at all: a host older than the plugin). */
function clientWithHost(opts: { enabled?: boolean; plugin?: false; exit?: ExecExit; status?: unknown } = {}) {
  const fake = fakeDeps(() => fakeChild(["studio\n"], [], opts.exit ?? { code: 0, signal: null }).child);
  const audit: unknown[] = [];
  const app = createCoreApp({ node: "mac", version: "v-test", procedures: opts.enabled === false || opts.plugin === false ? [] : execPlugin(fake.deps),
    plugins: opts.plugin === false ? [] : [{ name: "exec", version: "v-test", access: "secret", enabled: opts.enabled !== false }],
    audit: async (row) => void audit.push(row), onError: (e) => { throw e; } });
  const kit = makeKit({ status: opts.status ?? STATUS, exec: (argv) => argv[0] === "logger" ? { code: 0, stdout: "", stderr: "" } : undefined });
  kit.deps.hostUrl = (peer) => `http://${peer.ips[0]}:7710`;
  // The gate's job: the owner, checked fresh, reaches the secret-access route.
  kit.deps.fetch = async (url, init) => app(new Request(url, init), "100.64.0.1", "write", "owner@example.com", { login: "owner@example.com", node: "lab" });
  return { kit, fake, audit };
}

test("SSH evidence from the status: host keys, none while the source reports them, explicitly empty, or unknown", () => {
  expect([pve.tailscaleSsh, mac.tailscaleSsh]).toEqual([true, false]);
  const empty = structuredClone(SHIM_STATUS);
  (Object.values(empty.Peer) as { HostName: string; sshHostKeys?: string[] }[]).find(p => p.HostName === "mac")!.sshHostKeys = [];
  expect(parseTailscaleStatus(empty).peers.map(p => p.tailscaleSsh)).toEqual([false, false, false]);
  // A source that reports no host keys at all says nothing about SSH: absent is unknown, not "no SSH".
  expect([shimPve.tailscaleSsh, shimMac.tailscaleSsh]).toEqual([undefined, undefined]);
});

test("the transport is chosen per node: SSH on host keys, exec only on positive evidence, SSH when unknown", async () => {
  const kit = makeKit({ status: STATUS });
  expect((await runRoute(pve, kit.deps)).transport).toBe("ssh");
  expect((await runRoute(mac, kit.deps)).transport).toBe("exec");
  expect((await runRoute({ ...pve, self: true }, kit.deps)).transport).toBe("local");
  // Unknown with no hx host reachable: SSH, as before exec existed.
  expect((await runRoute(shimPve, kit.deps)).transport).toBe("ssh");
  kit.cleanup();
  // Unknown and the hx host advertises exec switched on: exec. Off or missing: SSH.
  for (const [opts, transport] of [[{}, "exec"], [{ enabled: false }, "ssh"], [{ plugin: false }, "ssh"]] as const) {
    const client = clientWithHost({ ...opts, status: SHIM_STATUS });
    const [, , peer] = parseTailscaleStatus(SHIM_STATUS).peers as [Peer, Peer, Peer];
    expect((await runRoute(peer, client.kit.deps)).transport).toBe(transport);
    client.kit.cleanup();
  }
});

test("a status without SSH host keys: SSH nodes keep SSH, an exec node still gets exec", async () => {
  // The SSH node's hx host predates exec: hx tries Tailscale SSH, not the exec error.
  const old = clientWithHost({ plugin: false, status: SHIM_STATUS });
  expect(await runOnPeers([{ ...shimMac }], ["hostname"], old.kit.deps, { login: () => "root" })).toBe(0);
  expect(old.kit.spawned).toEqual([["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "StrictHostKeyChecking=accept-new",
    "-o", "HostKeyAlias=mac.tail1234.ts.net", "root@100.64.0.3", "--", ": hx-ssh-v1; hostname"]]);
  expect(old.kit.err()).not.toContain("exec plugin");
  expect(old.fake.spawned).toEqual([]);
  old.kit.cleanup();

  const { kit, fake } = clientWithHost({ status: SHIM_STATUS });
  expect(await runOnPeers([{ ...shimMac }, { ...shimPve }], ["hostname"], kit.deps, { login: () => "root", json: true })).toBe(0);
  const json = JSON.parse(kit.out());
  expect(json.mac).toMatchObject({ ok: true, transport: "exec", data: { stdout: "studio\n" } });
  expect(json.pve).toMatchObject({ ok: true, transport: "ssh" });
  expect(fake.spawned).toEqual(["hostname"]);
  expect(kit.spawned.map(argv => argv.at(-3))).toEqual(["root@100.64.0.2"]);
  kit.cleanup();
});

test("run on a node without Tailscale SSH goes through its hx host's exec plugin; a Tailscale SSH node keeps ssh", async () => {
  const { kit, fake, audit } = clientWithHost({ exit: { code: 7, signal: null } });
  expect(await runOnPeers([mac], ["hostname"], kit.deps, { login: () => "root" })).toBe(7);
  expect(kit.out()).toBe("studio\n");
  expect(fake.spawned).toEqual(["hostname"]);
  expect(fake.syslog[0]).toMatchObject({ event: "start", caller: "owner@example.com", command: "hostname" });
  expect(audit).toHaveLength(2);
  expect(kit.spawned).toEqual([]);

  expect(await runOnPeers([pve, mac], ["hostname"], kit.deps, { login: () => "root", json: true })).toBe(7);
  const json = JSON.parse(kit.out().slice("studio\n".length));
  expect(json.mac).toMatchObject({ ok: false, status: 7, transport: "exec", data: { stdout: "studio\n" } });
  expect(json.pve).toMatchObject({ ok: true, transport: "ssh" });
  expect(kit.spawned).toEqual([["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "StrictHostKeyChecking=accept-new",
    "-o", "HostKeyAlias=pve.tail1234.ts.net", "root@100.64.0.2", "--", ": hx-ssh-v1; hostname"]]);

  expect(await runCaptured(mac, ["hostname"], kit.deps, "root")).toMatchObject({ code: 7, stdout: "studio\n", transport: "exec" });
  kit.cleanup();
});

test("a node without Tailscale SSH or an enabled exec plugin says what to do; nothing falls back to SSH keys", async () => {
  const { kit } = clientWithHost({ enabled: false });
  expect(await runOnPeers([mac], ["hostname"], kit.deps, { login: () => "root" })).toBe(255);
  expect(kit.err()).toContain("hx: @mac does not serve Tailscale SSH, so hx runs commands there through its hx host, and its exec plugin is off. On that machine run: hx plugin enable exec");
  expect(kit.spawned).toEqual([]);
  kit.cleanup();
  const none = makeKit({ status: STATUS });
  expect(await runOnPeers([mac], ["hostname"], none.deps)).toBe(255);
  expect(none.err()).toContain("and it has none reachable");
  expect(none.spawned).toEqual([]);
  none.cleanup();
});

test("hx ssh with one command follows the same negotiation; a terminal, forwards and cp stay SSH and say why on failure", async () => {
  const { publicMain } = await import("../src/public.ts");
  const { kit, fake } = clientWithHost();
  expect(await publicMain(["ssh", "mac", "--", "hostname"], kit.deps)).toBe(0);
  expect(kit.out()).toBe("studio\n");
  expect(fake.spawned).toEqual(["hostname"]);
  expect(kit.spawned).toEqual([]);
  // The local session audit records the transport.
  expect(kit.execed.find(argv => argv[0] === "logger")!.at(-1)).toContain('"transport":"exec"');
  await expect(publicMain(["ssh", "mac", "--root", "--", "id"], kit.deps)).rejects.toThrow("drop -l/--root");
  kit.cleanup();

  const ssh = makeKit({ status: STATUS, spawn: () => 255,
    exec: (argv) => argv[0] === "logger" ? { code: 0, stdout: "", stderr: "" } : argv[0] === "sh" ? { code: 0, stdout: "file\n", stderr: "" }
      : argv[0] === "ssh" ? { code: 255, stdout: "", stderr: "Permission denied (publickey)." } : undefined });
  expect(await publicMain(["ssh", "mac", "--root"], ssh.deps)).toBe(255);
  expect(ssh.spawned.at(-1)).toContain("root@mac.tail1234.ts.net");
  expect(ssh.err()).toContain("A terminal or port forward needs Tailscale SSH there; one command works without it: hx ssh mac -- <command>");
  await expect(publicMain(["cp", "/tmp/x", "@mac:/y", "--as", "root"], ssh.deps)).rejects
    .toThrow("Permission denied (publickey).\n@mac does not serve Tailscale SSH: hx cp and sync need it there");
  ssh.cleanup();
});

test("an exec run names the host account on stderr when it differs from the login; JSON and MCP report it as user", async () => {
  const { kit } = clientWithHost();
  expect(await runOnPeers([mac], ["hostname"], kit.deps, { login: () => "root" })).toBe(0);
  expect(kit.out()).toBe("studio\n");
  expect(kit.err()).toBe("hx: @mac has no Tailscale SSH, so this runs through its hx host as casey, not as root\n");
  kit.cleanup();

  const same = clientWithHost();
  expect(await runOnPeers([mac], ["hostname"], same.kit.deps, { login: () => "casey" })).toBe(0);
  expect(same.kit.err()).toBe("");
  expect(await runOnPeers([mac], ["hostname"], same.kit.deps, { login: () => "root", json: true })).toBe(0);
  expect(JSON.parse(same.kit.out().slice("studio\n".length)).mac).toMatchObject({ ok: true, transport: "exec", user: "casey" });
  expect(await runCaptured(mac, ["hostname"], same.kit.deps, "root")).toMatchObject({ code: 0, transport: "exec", user: "casey" });
  same.kit.cleanup();
});

test("piped input on an exec route is refused, not dropped; empty or terminal stdin runs", async () => {
  const { kit, fake, audit } = clientWithHost();
  kit.deps.stdinHasInput = async () => true;
  expect(await runOnPeers([mac], ["psql"], kit.deps, { login: () => "casey" })).toBe(2);
  expect(kit.err()).toContain("hx: @mac has no Tailscale SSH, and its hx host's exec cannot pass stdin; refusing to drop the piped input.");
  expect(fake.spawned).toEqual([]);
  expect(audit).toEqual([]);
  // Fan-out and JSON runs never read stdin, on either transport.
  expect(await runOnPeers([mac], ["hostname"], kit.deps, { login: () => "casey", json: true })).toBe(0);
  kit.deps.stdinHasInput = async () => false;
  expect(await runOnPeers([mac], ["hostname"], kit.deps, { login: () => "casey" })).toBe(0);
  kit.deps.stdinHasInput = async () => true;
  kit.deps.tty = { ...kit.deps.tty, stdin: true };
  expect(await runOnPeers([mac], ["hostname"], kit.deps, { login: () => "casey" })).toBe(0);
  expect(fake.spawned).toEqual(["hostname", "hostname", "hostname"]);
  kit.cleanup();
});

test("the generic form hx @node exec run refuses and points at hx run, whose exit status is the command's", async () => {
  const { publicMain } = await import("../src/public.ts");
  const { kit, fake } = clientWithHost({ exit: { code: 3, signal: null } });
  await expect(publicMain(["@mac", "exec", "run", "--argv", "false", "--yes"], kit.deps)).rejects.toThrow("use: hx @mac run -- <command...>");
  expect(fake.spawned).toEqual([]);
  expect(await publicMain(["@mac", "run", "--", "false"], kit.deps)).toBe(3);
  kit.cleanup();
});
