import { describe, expect, test } from "bun:test";
import { testHost } from "@hx-exec/sdk";
import type { Procedure } from "@hx-exec/sdk";
import { officialPlugins } from "../src/host/plugins.ts";
import { CHANGE_TIMEOUT_MS, READ_TIMEOUT_MS, normalizeUnit, svcPlugin, svcSettings, type SvcDeps, type SvcRun } from "../plugins/svc/index.ts";
import { spawnCapture } from "../plugins/svc/io.ts";

const SYSTEMCTL = ["systemctl", "--system", "--no-pager", "--no-ask-password"];
const SHOW = "--property=Id,Names,LoadState,ActiveState,SubState,Description,InvocationID";
const OLD = "a".repeat(32);
const NEW = "b".repeat(32);
const show = (id: string, o: { load?: string; active?: string; sub?: string; invocation?: string } = {}): SvcRun => ({ code: 0, stderr: "",
  stdout: [`Id=${id}`, `Names=${id}`, `LoadState=${o.load ?? "loaded"}`, `ActiveState=${o.active ?? "active"}`, `SubState=${o.sub ?? "running"}`,
    `Description=Demo = web`, `InvocationID=${o.invocation ?? OLD}`].join("\n") + "\n" });

type Script = (argv: string[], signal: AbortSignal) => SvcRun | Promise<SvcRun>;

/** The plugin over a scripted systemctl: every argv recorded, every deadline a controller the script may fire. */
function fixture(script: Script, settings?: unknown) {
  const calls: string[][] = [];
  const deadlines: { ms: number; controller: AbortController }[] = [];
  let clock = 1_700_000_000_000, ids = 0;
  const deps: SvcDeps = {
    run: async (argv, signal) => { calls.push(argv); return script(argv, signal); },
    deadline: (ms) => { const controller = new AbortController(); deadlines.push({ ms, controller }); return controller.signal; },
    now: () => clock++,
    uuid: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`,
  };
  const procs = svcPlugin(deps, settings) as Procedure[];
  const by = (action: string) => procs.find((p) => p.action === action)!;
  const host = testHost(procs, { node: "server", peer: "100.64.0.2" });
  const get = (action: string, query = "") => host.fetch(new Request(`http://local${by(action).path}${query ? `?${query}` : ""}`));
  const post = (action: string, body: unknown, type = "application/json") => host.fetch(new Request(`http://local/svc/${action}`,
    { method: "POST", headers: { "content-type": type }, body: typeof body === "string" ? body : JSON.stringify(body) }));
  return { calls, deadlines, get, post };
}
const error = async (r: Response) => ((await r.json()) as { error: string }).error;
/** A systemctl that answers show with `states` in turn and runs every change with `change`. */
const machine = (states: SvcRun[], change: SvcRun = { code: 0, stdout: "", stderr: "" }): Script => {
  let n = 0;
  return (argv) => argv.includes("show") ? states[Math.min(n++, states.length - 1)]! : change;
};

describe("svc settings", () => {
  test("default is an empty allowlist; entries are normalised like requests", () => {
    expect(svcSettings(undefined)).toEqual({ units: [] });
    expect(svcSettings({})).toEqual({ units: [] });
    expect(svcSettings({ units: ["nginx", "web@blue", "backup.timer", "-.mount"] }))
      .toEqual({ units: ["nginx.service", "web@blue.service", "backup.timer", "-.mount"] });
    expect(normalizeUnit("web@.service")).toBeUndefined();
    expect(normalizeUnit("web@")).toBeUndefined();
  });

  test.each([
    [[], "svc settings must be an object"],
    ["nginx", "svc settings must be an object"],
    [{ unit: ["nginx"] }, "unknown key unit (known: units)"],
    [{ units: "nginx" }, "units must be an array"],
    [{ units: [3] }, "got 3"],
    [{ units: ["ng*nx"] }, 'got "ng*nx"'],
    [{ units: ["a b"] }, 'got "a b"'],
    [{ units: ["web@.service"] }, "templates need an instance"],
    [{ units: ["nginx", "nginx.service"] }, "lists nginx.service more than once"],
  ])("%j is refused at host start", (value, message) => {
    expect(() => svcSettings(value)).toThrow(message);
    expect(() => officialPlugins.svc.procedures(value as never)).toThrow(message);
  });
});

describe("svc reads (unrestricted)", () => {
  test("list runs list-units with an optional pattern after --, argv only", async () => {
    const rows = [{ unit: "nginx.service", load: "loaded", active: "active", sub: "running", description: "Web", extra: 1 }, { unit: 7 }];
    const f = fixture(() => ({ code: 0, stdout: JSON.stringify(rows), stderr: "" }));
    const all = await f.get("list");
    expect(all.status).toBe(200);
    expect(await all.json()).toEqual([{ unit: "nginx.service", load: "loaded", active: "active", sub: "running", description: "Web" },
      { unit: "", load: "", active: "", sub: "", description: "" }]);
    expect((await f.get("list", "pattern=ng*")).status).toBe(200);
    expect(f.calls).toEqual([
      [...SYSTEMCTL, "list-units", "--all", "--type=service", "--output=json", "--"],
      [...SYSTEMCTL, "list-units", "--all", "--type=service", "--output=json", "--", "ng*"],
    ]);
    expect(f.deadlines.map((d) => d.ms)).toEqual([READ_TIMEOUT_MS, READ_TIMEOUT_MS]);
    for (const query of ["pattern=$(reboot)", "pattern=a&pattern=b", "pattern=a%20b"]) expect((await f.get("list", query)).status).toBe(400);
    expect(f.calls).toHaveLength(2);
  });

  test("status reads one unit by its normalised name; unknown 404, invalid 400", async () => {
    const f = fixture((argv) => argv.at(-1) === "nginx.service" ? show("nginx.service") : show(argv.at(-1)!, { load: "not-found" }));
    const ok = await f.get("status", "unit=nginx");
    expect(await ok.json()).toEqual({ unit: "nginx.service", load: "loaded", active: "active", sub: "running", description: "Demo = web" });
    expect(f.calls).toEqual([[...SYSTEMCTL, "show", SHOW, "--", "nginx.service"]]);
    const missing = await f.get("status", "unit=ghost");
    expect(missing.status).toBe(404);
    expect(await error(missing)).toBe("unit ghost.service not found");
    for (const query of ["", "unit=a%20b", "unit=--force", "unit=web@", "unit=x&unit=y"]) expect((await f.get("status", query)).status).toBe(400);
    expect(f.calls).toHaveLength(2);
  });

  test("a read that outlives its deadline is 504; failures and odd output are 502", async () => {
    const running = Promise.withResolvers<void>();
    const hung = fixture((_, signal) => new Promise<SvcRun>((_, reject) => { signal.addEventListener("abort", () => reject(signal.reason)); running.resolve(); }));
    const pending = hung.get("status", "unit=nginx");
    await running.promise;
    hung.deadlines[0]!.controller.abort();
    const timedOut = await pending;
    expect(timedOut.status).toBe(504);
    expect(await error(timedOut)).toBe("systemctl show nginx.service timed out after 10 s");
    const broken = fixture(() => ({ code: 1, stdout: "", stderr: "Failed to connect to bus: No such\u001b[2J medium\n" }));
    const reply = await broken.get("list");
    expect(reply.status).toBe(502);
    expect(await error(reply)).toBe("systemctl list-units failed (exit 1): Failed to connect to bus: No such[2J medium");
    expect((await fixture(() => ({ code: 0, stdout: "{}", stderr: "" })).get("list")).status).toBe(502);
  });
});

describe("svc changes", () => {
  test("the default empty allowlist refuses every change with 403 naming the setting, before any systemctl", async () => {
    const f = fixture(machine([show("nginx.service")]));
    for (const action of ["start", "stop", "restart"]) {
      const reply = await f.post(action, { unit: "nginx", confirm: true });
      expect(reply.status).toBe(403);
      expect(await error(reply)).toBe('unit nginx.service is not in svc\'s allowlist; add it to "settings": {"svc": {"units": [...]}} in this host\'s config and restart hx host');
    }
    const listed = fixture(machine([show("nginx.service")]), { units: ["nginx"] });
    expect((await listed.post("stop", { unit: "redis", confirm: true })).status).toBe(403);
    expect([...f.calls, ...listed.calls]).toEqual([]);
  });

  test("changes need a JSON body with a valid unit and confirm: true (400), checked before the allowlist", async () => {
    const f = fixture(machine([show("nginx.service")]), { units: ["nginx"] });
    const cases: [unknown, string?][] = [
      [{ unit: "nginx" }], [{ unit: "nginx", confirm: false }], [{ unit: "nginx", confirm: "true" }],
      [{ unit: "nginx", confirm: true, forceProtected: true }], [{ unit: "a b", confirm: true }], [{ confirm: true }],
      ["not json"], [[1]], [{ unit: "nginx", confirm: true }, "text/plain"],
    ];
    for (const [body, type] of cases) expect((await f.post("start", body, type)).status).toBe(400);
    expect(await error(await f.post("start", { unit: "nginx" }))).toBe("Confirm the change first (pass --yes, or confirm: true)");
    expect(await error(await f.post("start", { unit: "ghost" }))).toBe("Confirm the change first (pass --yes, or confirm: true)");
    expect(f.calls).toEqual([]);
  });

  test("start and stop: show, one systemctl action after --, one re-read; the new state is reported", async () => {
    const f = fixture(machine([show("nginx.service", { active: "inactive", sub: "dead", invocation: "" }), show("nginx.service", { invocation: NEW })]),
      { units: ["nginx.service"] });
    const reply = await f.post("start", { unit: "nginx", confirm: true });
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ ok: true, unit: "nginx.service", action: "start",
      status: { unit: "nginx.service", load: "loaded", active: "active", sub: "running", description: "Demo = web" } });
    expect(f.calls).toEqual([
      [...SYSTEMCTL, "show", SHOW, "--", "nginx.service"],
      [...SYSTEMCTL, "start", "--", "nginx.service"],
      [...SYSTEMCTL, "show", SHOW, "--", "nginx.service"],
    ]);
    expect(f.deadlines.map((d) => d.ms)).toEqual([READ_TIMEOUT_MS, CHANGE_TIMEOUT_MS, READ_TIMEOUT_MS]);
    // A failed re-read still reports the completed change, without a status.
    let n = 0;
    const g = fixture((argv) => argv.includes("show") ? (n++ ? { code: 1, stdout: "", stderr: "bus gone" } : show("nginx.service")) : { code: 0, stdout: "", stderr: "" },
      { units: ["nginx"] });
    expect(await (await g.post("stop", { unit: "nginx", confirm: true })).json()).toEqual({ ok: true, unit: "nginx.service", action: "stop" });
  });

  test("restart carries restart evidence: verified only for a new, running instance", async () => {
    const f = fixture(machine([show("web@blue.service"), show("web@blue.service", { invocation: NEW })]), { units: ["web@blue"] });
    const reply = await f.post("restart", { unit: "web@blue", confirm: true });
    expect(reply.status).toBe(200);
    const body = await reply.json() as { verification: { expected: string; observed: string } };
    expect(body).toMatchObject({ ok: true, unit: "web@blue.service", requestedUnit: "web@blue", action: "restart", status: { active: "active" },
      verification: { action: "restart", target: "server/web@blue.service", expected: OLD, observed: NEW, process: "completed", verdict: "verified", reason: "target ready" } });
    expect(body.verification.observed).not.toBe(body.verification.expected);
    expect(f.calls.filter((argv) => argv.includes("restart"))).toEqual([[...SYSTEMCTL, "restart", "--", "web@blue.service"]]);

    const same = fixture(machine([show("nginx.service")]), { units: ["nginx"] });
    const unchanged = await same.post("restart", { unit: "nginx", confirm: true });
    expect(unchanged.status).toBe(503);
    expect(await unchanged.json()).toMatchObject({ ok: false, verification: { verdict: "failed", reason: "instance unchanged" },
      error: "restart of nginx.service not verified: instance unchanged" });
    // A failed restart is still run once and reported with its evidence, never retried.
    const crashed = fixture(machine([show("nginx.service"), show("nginx.service", { active: "failed", sub: "failed", invocation: NEW })],
      { code: 1, stdout: "", stderr: "Job for nginx.service failed because the control process exited with error code.\n" }), { units: ["nginx"] });
    const failed = await crashed.post("restart", { unit: "nginx", confirm: true });
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({ verification: { process: "failed", verdict: "failed", reason: "target unhealthy" },
      error: "restart of nginx.service not verified: systemctl exited 1: Job for nginx.service failed because the control process exited with error code.; target unhealthy" });
    expect(crashed.calls.filter((argv) => argv.includes("restart"))).toHaveLength(1);
  });

  test("errors map to clear statuses: denied 403 with a hint, unknown 404, failed 502, deadline 504; never retried", async () => {
    const denied = fixture(machine([show("nginx.service")], { code: 1, stdout: "", stderr: "Failed to start nginx.service: Access denied\n" }), { units: ["nginx"] });
    const reply = await denied.post("start", { unit: "nginx", confirm: true });
    expect(reply.status).toBe(403);
    expect(await error(reply)).toBe("systemctl start nginx.service: permission denied (Failed to start nginx.service: Access denied); hx host must run as root, or a polkit rule must let its user manage units");
    const auth = fixture(machine([show("nginx.service")], { code: 1, stdout: "", stderr: "Failed to restart nginx.service: Interactive authentication required.\n" }), { units: ["nginx"] });
    expect((await auth.post("restart", { unit: "nginx", confirm: true })).status).toBe(403);

    const absent = fixture(machine([show("ghost.service", { load: "not-found", active: "inactive", sub: "dead", invocation: "" })]), { units: ["ghost"] });
    const missing = await absent.post("start", { unit: "ghost", confirm: true });
    expect(missing.status).toBe(404);
    expect(absent.calls).toHaveLength(1);
    const vanished = fixture(machine([show("nginx.service")], { code: 5, stdout: "", stderr: "Failed to stop nginx.service: Unit nginx.service not loaded.\n" }), { units: ["nginx"] });
    expect((await vanished.post("stop", { unit: "nginx", confirm: true })).status).toBe(404);

    const broken = fixture(machine([show("nginx.service")], { code: 1, stdout: "", stderr: "Job for nginx.service failed.\n" }), { units: ["nginx"] });
    const failed = await broken.post("start", { unit: "nginx", confirm: true });
    expect(failed.status).toBe(502);
    expect(await error(failed)).toBe("systemctl start nginx.service failed (exit 1): Job for nginx.service failed.");
    for (const f of [denied, vanished, broken]) expect(f.calls.filter((argv) => !argv.includes("show"))).toHaveLength(1);

    const slow = fixture((argv, signal) => argv.includes("show") ? show("nginx.service")
      : new Promise<SvcRun>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))), { units: ["nginx"] });
    const pending = slow.post("restart", { unit: "nginx", confirm: true });
    while (slow.calls.length < 2) await Promise.resolve();
    slow.deadlines[1]!.controller.abort();
    const timedOut = await pending;
    expect(timedOut.status).toBe(504);
    expect(await error(timedOut)).toBe("systemctl restart nginx.service timed out after 30 s; the job may still be running: check svc status before trying again");
    expect(slow.calls).toHaveLength(2);
  });
});

describe("svc real runner", () => {
  test("argv reaches the program literally (no shell); exit code, stdout and stderr come back", async () => {
    const script = "console.log(JSON.stringify(process.argv.slice(1))); console.error('warn'); process.exit(3)";
    const run = await spawnCapture([process.execPath, "-e", script, "--", "$(reboot)", "a;b"], AbortSignal.timeout(10_000));
    expect(run.code).toBe(3);
    expect(JSON.parse(run.stdout)).toContain("$(reboot)");
    expect(JSON.parse(run.stdout)).toContain("a;b");
    expect(run.stderr).toBe("warn\n");
  });

  test("an abort kills the child and rejects; output past the limit fails", async () => {
    const stop = new AbortController();
    const pending = spawnCapture([process.execPath, "-e", "setInterval(() => {}, 1000)"], stop.signal);
    stop.abort(new Error("deadline"));
    await expect(pending).rejects.toThrow("deadline");
    await expect(spawnCapture([process.execPath, "-e", "process.stdout.write('x'.repeat(5 * 1024 * 1024))"], AbortSignal.timeout(10_000)))
      .rejects.toThrow("output limit exceeded");
  });
});
