import { afterEach, describe, expect, test } from "bun:test";
import { powerPlugin, powerSettings, type PowerDeps } from "../plugins/power/index.ts";
import { realPowerDeps, runCondition } from "../plugins/power/io.ts";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { specsSettings } from "../plugins/specs/index.ts";
import { specsDarwinPlugin } from "../plugins/specs/darwin.ts";
import { realStoreIO } from "../plugins/secrets/io.ts";
import { operatorAccount } from "../src/host/operator-exec.ts";
import { forwardStore } from "../plugins/secrets/forward.ts";
import { secretsSettings } from "../plugins/secrets/index.ts";
import { makeKit, type Kit } from "./helpers.ts";

const kits: Kit[] = [];
afterEach(() => kits.splice(0).forEach((k) => k.cleanup()));

describe("secrets forwardTo", () => {
  test("stands alone and sends each call to the named node only", async () => {
    expect(secretsSettings({ forwardTo: "store" })).toEqual({ forwardTo: "store" });
    expect(() => secretsSettings({ forwardTo: "store", repo: "/r" })).toThrow("cannot be combined");

    const node = (name: string, ip: string) => ({ HostName: name, DNSName: `${name}.example.ts.net.`, TailscaleIPs: [ip], Online: true, OS: "linux", UserID: 1 });
    const k = makeKit({ status: { BackendState: "Running", Self: node("here", "100.64.0.1"), Peer: { a: node("store", "100.64.0.2") } } });
    kits.push(k);
    k.deps.hostUrl = (peer) => `http://${peer.ips[0]}:7710`;
    const calls: [string, unknown][] = [];
    (k.deps as { fetch: unknown }).fetch = async (url: string, init: RequestInit) => {
      calls.push([url, init.body]);
      return Response.json({ commit: "a".repeat(40) });
    };
    const target = { target: "app/key", alias: "app", path: ["key"] } as never;
    expect(await forwardStore("store", k.deps).mutate("set", target, "v")).toEqual({ commit: "a".repeat(40) });
    expect(calls).toEqual([["http://100.64.0.2:7710/secrets/set", JSON.stringify({ target: "app/key", confirm: true, value: "v" })]]);
    await expect(forwardStore("here", k.deps).check()).rejects.toThrow("not reachable");
    expect(calls).toHaveLength(1);
  });
});

describe("power checks", () => {
  test("adds configured conditions to the plan", async () => {
    const run = async function* (argv: string[]) {
      if (argv[0] === "/fail") throw new Error("failed");
      yield "tar tar -cf backup.tar data";
    };
    const signal = new AbortController().signal;
    const deps: PowerDeps = { ...realPowerDeps({ run }), inspect: async () => [], condition: (c) => runCondition(c, run, ["ps"], signal) };
    const settings = { checks: [{ name: "Archives", process: "^tar\\s" }, { name: "Gate", command: ["/fail"] }, { name: "Ok", command: ["/ok"] }] };
    const [plan] = powerPlugin(deps, settings);
    const url = new URL("http://host/power?action=suspend");
    const answer = await plan!.handler({ node: "n", peer: "p", url, request: new Request(url.href), otherWrites: () => 0 }) as { allowed: boolean; checks: { check: string; state: string }[] };
    expect(answer.allowed).toBe(false);
    expect(answer.checks.map((c) => [c.check, c.state])).toEqual([["Archives", "busy"], ["Gate", "busy"], ["Ok", "idle"]]);
    expect(() => powerSettings({ checks: [{ name: "x", command: ["relative"] }] })).toThrow("checks:");
  });
});

describe("secrets store operator account", () => {
  const settings = { repo: "/home/alice/store", remote: "origin", branch: "main", files: { app: "app.yaml" }, ageKeyFile: "/home/alice/age.txt" };
  const operator = { user: "alice", home: "/home/alice" };
  const account = () => ({ uid: 1000, gid: 100, home: "/home/alice" });

  test("applies only when the host is root and the config names an operator", () => {
    expect(operatorAccount(undefined, account, 0, "linux")).toBeUndefined();
    expect(operatorAccount(operator, account, 1000, "linux")).toBeUndefined();
    expect(operatorAccount(operator, account, 0, "linux")).toMatchObject({ uid: 1000, gid: 100, home: "/home/alice" });
    expect(() => operatorAccount(operator, account, 1001, "linux")).toThrow("must run as root or as alice");
  });

  test("git and sops run as the account, which owns the temporary tree until it is removed", async () => {
    const calls: { argv: string[]; cwd: string; env: Record<string, string>; stdin?: string }[] = [];
    const owned: [string, number, number][] = [];
    const io = realStoreIO(settings, { PATH: "/bin", HOME: "/root", SSH_AUTH_SOCK: "/root/agent" },
      () => ({ ...account(), exec: async (argv, options) => { calls.push({ argv, ...options }); return { code: 0, stdout: "ok" }; } }),
      async (path, uid, gid) => void owned.push([path, uid, gid]));
    expect(await io.git(["status"])).toEqual({ code: 0, stdout: "ok" });
    await io.sops(["set", "--value-stdin"], { cwd: "/tmp/tree", stdin: "value" });
    expect(calls.map(c => [c.argv, c.cwd, c.stdin])).toEqual([[["git", "status"], "/home/alice/store", undefined], [["sops", "set", "--value-stdin"], "/tmp/tree", "value"]]);
    expect(calls[0]!.env).toMatchObject({ PATH: "/bin", HOME: "/home/alice", GIT_TERMINAL_PROMPT: "0", SOPS_AGE_KEY_FILE: "/home/alice/age.txt", SSH_ASKPASS_REQUIRE: "force" });
    expect(calls[0]!.env.SSH_AUTH_SOCK).toBeUndefined();
    let dir = "";
    await io.temp(async tree => { dir = dirname(tree); expect(owned).toEqual([[dir, 1000, 100]]); });
    expect(existsSync(dir)).toBe(false);
  });

  test("without an account nothing changes hands", async () => {
    const owned: string[] = [];
    const io = realStoreIO(settings, {}, () => undefined, async path => void owned.push(path));
    let dir = "";
    await io.temp(async tree => { dir = dirname(tree); });
    expect(owned).toEqual([]);
    expect(existsSync(dir)).toBe(false);
  });
});

describe("specs inventory", () => {
  test("takes the disk plugin's inventory and nothing else", () => {
    const inventory = { node: { ata1: { name: "data", state: "expected" } } };
    expect(specsSettings({ inventory })).toEqual({ inventory });
    expect(specsSettings(undefined)).toEqual({});
    expect(specsSettings({})).toEqual({});
    expect(() => specsSettings({ inventory: [] })).toThrow("inventory");
    expect(() => specsSettings({ shares: {} })).toThrow('only "inventory"');
    expect(() => specsDarwinPlugin({} as never, { inventory })).toThrow("on macOS");
  });
});
