// svc on macOS: launchd jobs of gui/<uid> over a scripted launchctl, with the systemd backend's wire shape.
import { describe, expect, test } from "bun:test";
import { testHost } from "@hx-exec/sdk";
import type { Procedure } from "@hx-exec/sdk";
import { CHANGE_TIMEOUT_MS, READ_TIMEOUT_MS, svcPlugin, type SvcRun } from "../plugins/svc/index.ts";
import { realSvcDeps } from "../plugins/svc/io.ts";
import { globRegex, instanceId, launchdJob, normalizeLabel, parseList, parsePrint, svcDarwinPlugin, type SvcDarwinDeps } from "../plugins/svc/darwin.ts";
import { realDarwinSvcDeps } from "../plugins/svc/darwin-io.ts";

const L = "/bin/launchctl";
const LIST = `PID\tStatus\tLabel
-\t0\tcom.apple.SafariHistoryServiceAgent
595\t0\tcom.apple.Finder
-\t78\tcom.example.backup
-\t-9\tcom.example.crashy
812\t-\tcom.example.web
`;

/** `launchctl print gui/501/<label>` as macOS prints it. */
const print = (label: string, o: { state?: string; pid?: number; runs?: number; exit?: string } = {}) => `gui/501/${label} = {
\tactive count = ${o.pid ? 1 : 0}
\tpath = /Users/owner/Library/LaunchAgents/${label}.plist
\ttype = LaunchAgent
\tstate = ${o.state ?? (o.pid ? "running" : "not running")}

\tprogram = /usr/local/bin/web
\targuments = {
\t\t/usr/local/bin/web
\t\t--port=8080
\t}

\tinherited environment = {
\t\tSSH_AUTH_SOCK => /private/tmp/com.apple.launchd.x/Listeners
\t}

\tdefault environment = {
\t\tPATH => /usr/bin:/bin:/usr/sbin:/sbin
\t}

\tenvironment = {
\t\tXPC_SERVICE_NAME => ${label}
\t}

\tdomain = gui/501 [100005]
\tasid = 100005
\tminimum runtime = 10
\texit timeout = 5
\truns = ${o.runs ?? 1}${o.pid ? `\n\tpid = ${o.pid}` : ""}
\tforks = 0
\texecs = 1
\tinitialized = 1
\ttrampolined = 1
\tlast exit code = ${o.exit ?? "(never exited)"}

\tendpoints = {
\t\t"com.example.mach" = {
\t\t\tport = 0x1a03
\t\t\tactive = 0
\t\t\tmanaged = 1
\t\t}
\t}

\tspawn type = daemon (3)
\tproperties = keepalive | runatload | inferred program
}
`;
const ok = (stdout: string): SvcRun => ({ code: 0, stdout, stderr: "" });
const notFound: SvcRun = { code: 113, stdout: "", stderr: 'Could not find service "ghost" in domain for user gui: 501\n' };

type Script = (argv: string[], signal: AbortSignal) => SvcRun | Promise<SvcRun>;
function fixture(script: Script, settings?: unknown) {
  const calls: string[][] = [];
  const deadlines: { ms: number; controller: AbortController }[] = [];
  let clock = 1_700_000_000_000, ids = 0;
  const deps: SvcDarwinDeps = {
    uid: 501,
    run: async (argv, signal) => { calls.push(argv); return script(argv, signal); },
    deadline: (ms) => { const controller = new AbortController(); deadlines.push({ ms, controller }); return controller.signal; },
    now: () => clock++,
    uuid: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`,
  };
  const host = testHost(svcDarwinPlugin(deps, settings) as Procedure[], { node: "laptop", peer: "100.64.0.2" });
  const get = (path: string) => host.fetch(new Request(`http://local${path}`));
  const post = (action: string, body: unknown) => host.fetch(new Request(`http://local/svc/${action}`,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  return { calls, deadlines, get, post };
}
/** launchctl answering print with `prints` in turn and every change with `change`. */
const machine = (prints: SvcRun[], change: SvcRun = ok("")): Script => {
  let n = 0;
  return (argv) => argv[1] === "print" ? prints[Math.min(n++, prints.length - 1)]! : change;
};
const error = async (r: Response) => ((await r.json()) as { error: string }).error;
const strip = (procs: unknown[]) => procs.map((p) => { const { handler: _, ...rest } = p as Procedure; return rest; });

describe("svc on macOS: wire shape and settings", () => {
  test("the same procedures as the systemd backend, handlers aside", () => {
    expect(strip(svcDarwinPlugin({ ...realSvcDeps(), uid: 501 }))).toEqual(strip(svcPlugin(realSvcDeps())));
  });

  test("units are exact launchd labels: no .service suffix, no globs or escapes; a bad uid refuses to start", () => {
    expect(normalizeLabel("com.example.backup")).toBe("com.example.backup");
    for (const bad of ["a b", "com.*", "x\\x2d", "-flag", "", 3]) expect(normalizeLabel(bad)).toBeUndefined();
    const deps = { ...realSvcDeps(), uid: 501 };
    expect(() => svcDarwinPlugin(deps, { units: ["com.*"] })).toThrow('exact launchd labels (no globs), got "com.*"');
    expect(() => svcDarwinPlugin(deps, { units: ["a.b", "a.b"] })).toThrow("lists a.b more than once");
    expect(() => svcDarwinPlugin({ ...deps, uid: -1 })).toThrow("invalid user id");
    expect(realDarwinSvcDeps({ uid: 7 }).uid).toBe(7);
  });

  test("parsers: list rows, the top level of print, and a per-instance identity", () => {
    expect(parseList(LIST)).toEqual([
      { unit: "com.apple.Finder", load: "loaded", active: "active", sub: "running", description: "pid 595" },
      { unit: "com.apple.SafariHistoryServiceAgent", load: "loaded", active: "inactive", sub: "not running", description: "last exit 0" },
      { unit: "com.example.backup", load: "loaded", active: "failed", sub: "not running", description: "last exit 78" },
      { unit: "com.example.crashy", load: "loaded", active: "failed", sub: "not running", description: "last exit -9" },
      { unit: "com.example.web", load: "loaded", active: "active", sub: "running", description: "pid 812" },
    ]);
    const { fields, args } = parsePrint(print("com.example.web", { pid: 812, runs: 4, exit: "78: EX_CONFIG" }));
    expect(fields.state).toBe("running");
    expect(fields.active).toBeUndefined();
    expect(args).toEqual(["/usr/local/bin/web", "--port=8080"]);
    const job = launchdJob(print("com.example.web", { pid: 812, runs: 4, exit: "78: EX_CONFIG" }));
    expect(job).toEqual({ state: "running", running: true, pid: 812, runs: 4, lastExit: 78, signal: "", type: "LaunchAgent",
      path: "/Users/owner/Library/LaunchAgents/com.example.web.plist", program: "/usr/local/bin/web" });
    expect(instanceId("w", job)).toMatch(/^[a-f0-9]{32}$/);
    expect(instanceId("w", { ...job, runs: 5 })).not.toBe(instanceId("w", job));
    expect(instanceId("w", { ...job, pid: null })).toBe("");
    expect(globRegex("com.*")!.test("comXfoo")).toBe(false);
    expect(globRegex("com.[!a]?")!.test("com.bc")).toBe(true);
    expect(globRegex("[z-a]")).toBeUndefined();
  });
});

describe("svc on macOS: reads", () => {
  test("list is launchctl list, filtered in process by the glob", async () => {
    const f = fixture(() => ok(LIST));
    const all = await f.get("/svc?pattern=com.example.*");
    expect((await all.json() as { unit: string }[]).map((r) => r.unit)).toEqual(["com.example.backup", "com.example.crashy", "com.example.web"]);
    expect(f.calls).toEqual([[L, "list"]]);
    expect(f.deadlines.map((d) => d.ms)).toEqual([READ_TIMEOUT_MS]);
    expect((await f.get("/svc?pattern=%5Bz-a%5D")).status).toBe(400);
  });

  test("status prints gui/<uid>/<label>; unknown 404, invalid 400", async () => {
    const f = fixture((argv) => argv[2] === "gui/501/com.example.web" ? ok(print("com.example.web", { pid: 812, runs: 3, exit: "0" })) : notFound);
    expect(await (await f.get("/svc/status?unit=com.example.web")).json()).toEqual({ unit: "com.example.web", load: "loaded", active: "active",
      sub: "running", description: "/usr/local/bin/web (pid 812, runs 3, last exit 0)" });
    const missing = await f.get("/svc/status?unit=ghost");
    expect(missing.status).toBe(404);
    expect(await error(missing)).toBe("unit ghost not found in gui/501");
    expect((await f.get("/svc/status?unit=a%20b")).status).toBe(400);
    expect(f.calls).toEqual([[L, "print", "gui/501/com.example.web"], [L, "print", "gui/501/ghost"]]);
  });
});

describe("svc on macOS: changes", () => {
  const units = { units: ["com.example.web"] };

  test("the allowlist and confirm gate every change before launchctl", async () => {
    const f = fixture(machine([ok(print("com.example.web"))]));
    expect((await f.post("start", { unit: "com.example.web", confirm: true })).status).toBe(403);
    const listed = fixture(machine([ok(print("com.example.web"))]), units);
    expect((await listed.post("start", { unit: "com.example.web" })).status).toBe(400);
    expect((await listed.post("start", { unit: "com.example.*", confirm: true })).status).toBe(400);
    expect([...f.calls, ...listed.calls]).toEqual([]);
  });

  test("start: one kickstart, then one re-read; no new run read back is said", async () => {
    const f = fixture(machine([ok(print("com.example.web", { runs: 1, exit: "0" })), ok(print("com.example.web", { runs: 2, exit: "0" }))]), units);
    const reply = await f.post("start", { unit: "com.example.web", confirm: true });
    expect(await reply.json()).toMatchObject({ ok: true, unit: "com.example.web", action: "start", status: { active: "inactive" } });
    expect(f.calls).toEqual([[L, "print", "gui/501/com.example.web"], [L, "kickstart", "gui/501/com.example.web"], [L, "print", "gui/501/com.example.web"]]);
    expect(f.deadlines.map((d) => d.ms)).toEqual([READ_TIMEOUT_MS, CHANGE_TIMEOUT_MS, READ_TIMEOUT_MS]);
    const idle = fixture(machine([ok(print("com.example.web", { runs: 1 }))]), units);
    expect(((await (await idle.post("start", { unit: "com.example.web", confirm: true })).json()) as { detail: string }).detail)
      .toBe("no new run of com.example.web read back; check svc status");
  });

  test("stop: SIGTERM once; a KeepAlive job back with a new pid, or the same pid, is said; not running sends nothing", async () => {
    const back = fixture(machine([ok(print("com.example.web", { pid: 812 })), ok(print("com.example.web", { pid: 900, runs: 2 }))]), units);
    const reply = await back.post("stop", { unit: "com.example.web", confirm: true });
    expect(await reply.json()).toMatchObject({ ok: true, action: "stop",
      detail: "com.example.web is running again (pid 900): launchd restarts KeepAlive jobs; launchctl bootout gui/501/com.example.web keeps it stopped" });
    expect(back.calls[1]).toEqual([L, "kill", "SIGTERM", "gui/501/com.example.web"]);
    const stopped = fixture(machine([ok(print("com.example.web", { pid: 812 })), ok(print("com.example.web", { exit: "0" }))]), units);
    const clean = await (await stopped.post("stop", { unit: "com.example.web", confirm: true })).json() as Record<string, unknown>;
    expect(clean.detail).toBeUndefined();
    expect(clean.status).toMatchObject({ active: "inactive", sub: "not running" });
    const lingering = fixture(machine([ok(print("com.example.web", { pid: 812 }))]), units);
    expect(((await (await lingering.post("stop", { unit: "com.example.web", confirm: true })).json()) as { detail: string }).detail).toContain("still running (pid 812)");
    const idle = fixture(machine([ok(print("com.example.web"))]), units);
    expect(await (await idle.post("stop", { unit: "com.example.web", confirm: true })).json()).toMatchObject({ ok: true, detail: "com.example.web was not running; nothing to stop" });
    expect(idle.calls).toHaveLength(1);
  });

  test("restart: kickstart -k, verified by a new running instance in the response evidence", async () => {
    const f = fixture(machine([ok(print("com.example.web", { pid: 812, runs: 1 })), ok(print("com.example.web", { pid: 900, runs: 2 }))]), units);
    const reply = await f.post("restart", { unit: "com.example.web", confirm: true });
    expect(reply.status).toBe(200);
    const body = await reply.json() as { ok: boolean; requestedUnit: string; verification: unknown };
    expect(f.calls[1]).toEqual([L, "kickstart", "-k", "gui/501/com.example.web"]);
    const proof = body.verification as { expected: string; observed: string };
    expect(proof).toMatchObject({ action: "restart", target: "laptop/com.example.web", process: "completed", verdict: "verified", reason: "target ready" });
    expect(proof.observed).toMatch(/^[a-f0-9]{32}$/);
    expect(proof.observed).not.toBe(proof.expected);
    expect(body.requestedUnit).toBe("com.example.web");
  });

  test("restart of a job that exits at once is 503 target unhealthy; same instance is instance unchanged", async () => {
    const quick = fixture(machine([ok(print("com.example.web", { runs: 1, exit: "0" })), ok(print("com.example.web", { runs: 2, exit: "0" }))]), units);
    const reply = await quick.post("restart", { unit: "com.example.web", confirm: true });
    expect(reply.status).toBe(503);
    expect(await error(reply)).toBe("restart of com.example.web not verified: missing identity");
    const same = fixture(machine([ok(print("com.example.web", { pid: 812 }))]), units);
    const unchanged = await same.post("restart", { unit: "com.example.web", confirm: true });
    expect(await error(unchanged)).toBe("restart of com.example.web not verified: instance unchanged");
  });

  test("launchctl refusals: denied 403 with the domain, gone 404, other 502; a deadline 504; never retried", async () => {
    const denied = fixture(machine([ok(print("com.example.web"))], { code: 1, stdout: "", stderr: "Operation not permitted while System Integrity Protection is engaged\n" }), units);
    const r1 = await denied.post("start", { unit: "com.example.web", confirm: true });
    expect(r1.status).toBe(403);
    expect(await error(r1)).toContain("manages only jobs in gui/501");
    const gone = fixture(machine([ok(print("com.example.web"))], notFound), units);
    expect((await gone.post("start", { unit: "com.example.web", confirm: true })).status).toBe(404);
    const broken = fixture(machine([ok(print("com.example.web"))], { code: 5, stdout: "", stderr: "Input/output error\n" }), units);
    expect((await broken.post("start", { unit: "com.example.web", confirm: true })).status).toBe(502);
    const started = Promise.withResolvers<void>();
    const hung = fixture((argv, signal) => argv[1] === "print" ? ok(print("com.example.web"))
      : new Promise<SvcRun>((_, reject) => { signal.addEventListener("abort", () => reject(signal.reason)); started.resolve(); }), units);
    const pending = hung.post("start", { unit: "com.example.web", confirm: true });
    await started.promise;
    hung.deadlines[1]!.controller.abort();
    const timedOut = await pending;
    expect(timedOut.status).toBe(504);
    expect(await error(timedOut)).toBe("launchctl kickstart com.example.web timed out after 30 s; check svc status before trying again");
    for (const f of [denied, gone, broken, hung]) expect(f.calls.filter((c) => c[1] !== "print")).toHaveLength(1);
  });
});
