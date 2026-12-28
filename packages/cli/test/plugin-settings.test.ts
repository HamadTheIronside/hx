import { afterEach, describe, expect, test } from "bun:test";
import { powerPlugin, powerSettings, type PowerDeps } from "../plugins/power/index.ts";
import { realPowerDeps, runCondition } from "../plugins/power/io.ts";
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
