// Plugin `jobs`: systemd timers of the system manager on this machine. jobs.list and jobs.status read any timer;
// jobs.run starts the service a timer activates now, only for timers in the host's allowlist (settings.jobs.timers,
// empty by default), after confirm: true, and only when that service is a loaded, idle oneshot. One
// `systemctl start --no-block` that is never retried, then one re-read that must show the new run.
// Jobs that plugin files declare (`ctx.pluginJobs`) are listed beside the timers on every platform; jobs.run starts
// one after confirm: true, without an allowlist (the host owner installed the file that declares it).
import { defineModule, type PluginJobState, type PluginJobs } from "@hx-exec/sdk";
import { PATTERN, UNIT } from "../../src/machine-wire.ts";
import { globRegex } from "../svc/darwin.ts";
import { realJobsDeps } from "./io.ts";

/** A finished systemctl call. */
export interface JobsRun { code: number; stdout: string; stderr: string }

export interface JobsDeps {
  /** Run argv (no shell); rejects when `signal` aborts or the output is too large. */
  run(argv: string[], signal: AbortSignal): Promise<JobsRun>;
  /** A fresh deadline of `ms`. */
  deadline(ms: number): AbortSignal;
}

export interface JobsSettings {
  /** Timers jobs.run may trigger, exact names (`backup` means `backup.timer`). Default none. */
  timers?: string[];
}

export type JobResult = "ok" | "failed" | "running" | "unknown";
export interface Job {
  timer: string;
  service: string;
  enabled: boolean;
  schedule: string;
  nextRunAt: number | null;
  lastRunAt: number | null;
  result: JobResult;
  durationMs: number | null;
}
export interface JobStatus extends Job {
  /** The activated service's systemd state. */
  load: string;
  active: string;
  sub: string;
  type: string;
  /** In this host's allowlist (settings.jobs.timers). */
  allowed: boolean;
  /** Why jobs.run would refuse this timer now, or null when it would run it. */
  runBlocked: string | null;
}

/** Deadline of one read (list-timers, show). */
export const READ_TIMEOUT_MS = 10_000;
/** Deadline of `systemctl start --no-block`: it only queues the job. */
export const RUN_TIMEOUT_MS = 15_000;

const SYSTEMCTL = ["systemctl", "--system", "--no-pager", "--no-ask-password"];
const TIMER_FIELDS = "--property=Id,Unit,ActiveState,TimersCalendar,TimersMonotonic,RandomizedDelayUSec";
const SERVICE_FIELDS = "--property=Id,LoadState,ActiveState,SubState,Type,RemainAfterExit,RefuseManualStart,Result,Job,InvocationID,"
  + "ExecMainStartTimestamp,ExecMainExitTimestamp";
const MAX_TIMERS = 1024;

/** A client mistake or a service manager refusal: answered with `status` and the message. */
export class JobsError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
export const fail = (status: number, message: string): never => { throw new JobsError(status, message); };

const isUnit = (value: unknown, suffix: string): value is string =>
  typeof value === "string" && value.length <= 255 && UNIT.test(value) && value.endsWith(suffix) && !value.includes("@.");

/** A timer name as systemd takes it: a bare name is a `.timer`. Undefined when invalid. */
export function normalizeTimer(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 255 || !UNIT.test(value)) return undefined;
  const name = value.endsWith(".timer") ? value : `${value}.timer`;
  return isUnit(name, ".timer") ? name : undefined;
}
const timerName = (value: unknown) => normalizeTimer(value) ?? fail(400, "Invalid timer name (a systemd .timer unit)");

/** Validated settings (`{"settings": {"jobs": {"timers": [...]}}}`) with names normalised; throws a clear Error. */
export function jobsSettings(value: unknown, normalize = normalizeTimer, names = "exact systemd timer names (no globs)"): { timers: string[] } {
  if (value === undefined) return { timers: [] };
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error('jobs settings must be an object like {"timers": ["backup.timer"]}');
  const unknown = Object.keys(value).filter((key) => key !== "timers");
  if (unknown.length) throw new Error(`jobs settings: unknown key ${unknown.join(", ")} (known: timers)`);
  const raw = (value as JobsSettings).timers;
  if (raw === undefined) return { timers: [] };
  if (!Array.isArray(raw)) throw new Error("jobs settings: timers must be an array of timer names");
  const timers: string[] = [];
  for (const entry of raw) {
    const name = normalize(entry);
    if (name === undefined) throw new Error(`jobs settings: timers entries must be ${names}, got ${JSON.stringify(entry)}`);
    if (timers.includes(name)) throw new Error(`jobs settings: timers lists ${name} more than once`);
    timers.push(name);
  }
  return { timers };
}

/** systemd's microseconds (a number, a digit string or `@<seconds>` from --timestamp=unix) as epoch ms, else null. */
const micros = (value: unknown): number | null => {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? Math.floor(n / 1000) : null;
};
const stamp = (value: string | undefined) => value && /^@\d+$/.test(value) ? Number(value.slice(1)) * 1000 || null : null;
/** `OnCalendar=...` and `OnUnitActiveUSec=...` expressions of a timer, as one line. */
const schedule = (timer: Record<string, string>) => {
  const all = [timer.TimersCalendar, timer.TimersMonotonic].flatMap((text = "") => [...text.matchAll(/\{ (On[^;]+?) ;[^}]*\}/g)].map((m) => m[1]!.replace(/USec=/, "=")));
  const delay = timer.RandomizedDelayUSec;
  return (all.join("; ") + (delay && delay !== "0" ? ` (jitter up to ${delay})` : "")).replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 512);
};
/** `systemctl show` blocks of `Key=Value` lines, by Id. */
const blocks = (text: string) => new Map(text.trim().split(/\n\n+/).map((block) => {
  const row: Record<string, string> = {};
  for (const line of block.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) row[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return [row.Id ?? "", row] as const;
}));

/** One printable line of a tool's message, safe for a terminal. */
export const reason = (stderr: string) => stderr.split("\n").map((line) => line.replace(/[\p{Cc}\p{Cf}]/gu, "").trim()).find(Boolean)?.slice(0, 200) ?? "";
const DENIED = /access denied|interactive authentication required|not authorized|permission denied|polkit/i;

/** Why the service behind a timer cannot be started now, or null. */
export function runBlocked(service: Record<string, string> | undefined, name: string): string | null {
  if (!service || service.Id !== name || service.LoadState !== "loaded") return `${name} is not loaded`;
  if (service.Type !== "oneshot" || service.RemainAfterExit === "yes") return `${name} is not a oneshot service; use svc for long-running services`;
  if (service.RefuseManualStart === "yes") return `${name} refuses manual start`;
  if (service.Job || !["inactive", "failed"].includes(service.ActiveState ?? "")) return `${name} is already running or queued`;
  return null;
}

/** The allowlist refusal jobs.status reports and jobs.run answers with. */
export const notAllowed = (timer: string) =>
  `${timer} is not in jobs' allowlist; add it to "settings": {"jobs": {"timers": [...]}} in this host's config and restart hx host`;

/** The `{timer, confirm: true}` body of a run, checked in order: JSON, fields, timer, confirm, then the allowlist. */
export async function runRequest(request: Request, normalize: (value: unknown) => string | undefined, invalid: string, allowed: Set<string>) {
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") fail(400, "Expected a JSON body");
  const input: unknown = await request.json().catch(() => undefined);
  if (!input || typeof input !== "object" || Array.isArray(input)) return fail(400, "Expected {timer, confirm: true}");
  const body = input as Record<string, unknown>;
  const extra = Object.keys(body).find((key) => key !== "timer" && key !== "confirm");
  if (extra !== undefined) fail(400, `unknown field "${extra}" (expected timer and confirm)`);
  const timer = normalize(body.timer) ?? fail(400, invalid);
  if (body.confirm !== true) fail(400, "Confirm the run first (pass --yes, or confirm: true)");
  if (!allowed.has(timer)) fail(403, `timer ${notAllowed(timer)}`);
  return timer;
}

export function jobsPlugin(deps: JobsDeps, settings?: unknown) {
  const allowed = new Set(jobsSettings(settings).timers);
  const starting = new Set<string>();

  async function systemctl(args: string[], signal: AbortSignal, ms: number, what: string): Promise<JobsRun> {
    const deadline = deps.deadline(ms);
    try { return await deps.run([...SYSTEMCTL, ...args], AbortSignal.any([signal, deadline])); }
    catch (error) {
      if (deadline.aborted && !signal.aborted) return fail(504, `${what} timed out after ${ms / 1000} s`);
      throw error;
    }
  }
  async function show(fields: string, units: string[], signal: AbortSignal) {
    if (!units.length) return new Map<string, Record<string, string>>();
    const run = await systemctl(["show", "--timestamp=unix", fields, "--", ...units], signal, READ_TIMEOUT_MS, "systemctl show");
    if (run.code !== 0) return fail(502, `systemctl show failed (exit ${run.code}): ${reason(run.stderr)}`);
    return blocks(run.stdout);
  }

  async function collect(signal: AbortSignal, pattern?: string, only?: string) {
    const run = await systemctl(["list-timers", "--all", "--output=json", "--", ...(only ? [only] : pattern ? [pattern] : [])],
      signal, READ_TIMEOUT_MS, "systemctl list-timers");
    if (run.code !== 0) return fail(502, `systemctl list-timers failed (exit ${run.code}): ${reason(run.stderr)}`);
    let rows: unknown;
    try { rows = JSON.parse(run.stdout || "[]"); } catch { rows = undefined; }
    if (!Array.isArray(rows) || rows.length > MAX_TIMERS) return fail(502, "systemctl list-timers returned unrecognised output");
    const listed = rows.filter((row): row is Record<string, unknown> & { unit: string } => isUnit(row?.unit, ".timer"))
      .filter((row) => !only || row.unit === only);
    const timers = await show(TIMER_FIELDS, listed.map((row) => row.unit), signal);
    const serviceOf = (row: { unit: string; activates?: unknown }) => {
      const unit = timers.get(row.unit)?.Unit ?? row.activates;
      return isUnit(unit, ".service") ? unit : "";
    };
    const services = await show(SERVICE_FIELDS, [...new Set(listed.map(serviceOf).filter(Boolean))], signal);
    return listed.map((row) => {
      const timer = timers.get(row.unit) ?? {};
      const name = serviceOf(row);
      const service = services.get(name);
      const startedAt = stamp(service?.ExecMainStartTimestamp);
      const exitedAt = stamp(service?.ExecMainExitTimestamp);
      const running = service?.ActiveState === "activating" || (service?.ActiveState === "active" && service.RemainAfterExit !== "yes" && service.Type === "oneshot");
      const result: JobResult = running ? "running" : !startedAt || !service?.Result ? "unknown" : service.Result === "success" ? "ok" : "failed";
      const enabled = timer.ActiveState === "active";
      const job: Job = { timer: row.unit, service: name, enabled, schedule: schedule(timer), nextRunAt: enabled ? micros(row.next) : null,
        lastRunAt: micros(row.last) ?? startedAt, result,
        durationMs: !running && startedAt !== null && exitedAt !== null && exitedAt >= startedAt ? exitedAt - startedAt : null };
      return { job, service };
    }).sort((a, b) => a.job.timer.localeCompare(b.job.timer));
  }

  async function status(timer: string, signal: AbortSignal): Promise<JobStatus & { invocation: string }> {
    const found = (await collect(signal, undefined, timer))[0] ?? fail(404, `timer ${timer} not found`);
    const { job, service } = found;
    const blocked = !job.service ? `${timer} does not activate a service` : runBlocked(service, job.service);
    return { ...job, load: service?.LoadState ?? "", active: service?.ActiveState ?? "", sub: service?.SubState ?? "", type: service?.Type ?? "",
      allowed: allowed.has(timer), runBlocked: allowed.has(timer) ? blocked : notAllowed(timer),
      invocation: service?.InvocationID ?? "" };
  }
  const visible = ({ invocation: _, ...rest }: JobStatus & { invocation: string }): JobStatus => rest;

  async function runNow(request: Request) {
    const timer = await runRequest(request, normalizeTimer, "Invalid timer name (a systemd .timer unit)", allowed);
    if (starting.has(timer)) fail(409, `${timer} is already being started on this host`);
    starting.add(timer);
    try {
      const before = await status(timer, request.signal);
      if (before.runBlocked) fail(409, before.runBlocked);
      const run = await systemctl(["start", "--no-block", "--job-mode=fail", "--", before.service], request.signal, RUN_TIMEOUT_MS,
        `systemctl start ${before.service}`);
      if (run.code !== 0) {
        const why = reason(run.stderr);
        if (DENIED.test(why)) {
          fail(403, `systemctl start ${before.service}: permission denied (${why}); hx host must run as root, or a polkit rule must let its user start units`);
        }
        fail(502, `systemctl start ${before.service} failed (exit ${run.code})${why ? `: ${why}` : ""}`);
      }
      // One re-read, never a retry: a queued job or a new invocation is the evidence the run started.
      const after = await status(timer, request.signal).catch(() => undefined);
      const started = !!after && after.service === before.service
        && (after.active === "activating" || after.active === "active" || (!!after.invocation && after.invocation !== before.invocation));
      if (!started) {
        return Response.json({ error: `no new run of ${before.service} read back; check jobs status before trying again`,
          ...(after ? { status: visible(after) } : {}) }, { status: 502 });
      }
      return { ok: true, timer, service: before.service, disposition: "started", status: visible(after) };
    } finally { starting.delete(timer); }
  }

  return jobsProcedures({
    list: async (pattern, signal) => (await collect(signal, pattern)).map((row) => row.job),
    status: async (raw, signal) => visible(await status(timerName(raw), signal)),
    run: runNow,
  });
}

export interface JobsHandlers {
  /** `pattern` is already checked against PATTERN. */
  list(pattern: string | undefined, signal: AbortSignal): Promise<unknown>;
  status(timer: string | undefined, signal: AbortSignal): Promise<unknown>;
  run(request: Request): Promise<unknown>;
}

const answer = async <T>(work: () => Promise<T>): Promise<T | Response> => {
  try { return await work(); }
  catch (error) {
    if (error instanceof JobsError) return Response.json({ error: error.message }, { status: error.status });
    throw error;
  }
};

const string = { type: "string" } as const;
const at = { type: ["integer", "null"] } as const;
const timerSchema = { ...string, pattern: UNIT.source, maxLength: 255, description: "Exact launchd label on macOS, timer name on Linux (defaults to .timer)" } as const;
const jobProps = { timer: string, service: string, enabled: { type: "boolean" }, schedule: string, nextRunAt: at, lastRunAt: at,
  result: { type: "string", enum: ["ok", "failed", "running", "unknown"] }, durationMs: at } as const;
const statusSchema = { type: "object", properties: { ...jobProps, load: string, active: string, sub: string, type: string,
  allowed: { type: "boolean" }, runBlocked: { type: ["string", "null"] } } } as const;

/** A plugin job as a timer row: `service` carries its summary, `type` "plugin" marks it in status. */
const pluginRow = (job: PluginJobState): Job => ({ timer: job.name, service: job.summary, enabled: true, schedule: job.schedule,
  nextRunAt: job.nextRunAt, lastRunAt: job.lastRunAt, result: job.running ? "running" : job.result ?? "unknown", durationMs: job.durationMs });
const pluginStatus = (job: PluginJobState): JobStatus => ({ ...pluginRow(job), load: "loaded", active: job.running ? "activating" : "inactive",
  sub: job.running ? "running" : "waiting", type: "plugin", allowed: true, runBlocked: job.running ? `${job.name} is already running` : null });
const pluginJob = (jobs: PluginJobs | undefined, name: unknown) => jobs?.list().find((job) => job.name === name);

/** Start the plugin job a run request names; undefined when it names none, so the platform's timers answer. */
async function runPluginJob(request: Request, jobs: PluginJobs | undefined) {
  if (!jobs?.list().length) return undefined;
  const input = await request.clone().json().catch(() => undefined) as { timer?: unknown } | null | undefined;
  const name = pluginJob(jobs, input?.timer)?.name;
  if (name === undefined) return undefined;
  await runRequest(request, () => name, "Invalid job name", new Set([name]));
  if (!jobs.run(name)) fail(409, pluginStatus(pluginJob(jobs, name)!).runBlocked ?? `${name} cannot start: hx host is stopping`);
  return { ok: true, timer: name, service: pluginJob(jobs, name)!.summary, disposition: "started", status: pluginStatus(pluginJob(jobs, name)!) };
}

/** jobs' procedures over a platform's handlers: one wire shape for every backend. */
export function jobsProcedures(handlers: JobsHandlers) {
  return defineModule("jobs", [
    { action: "list", method: "GET", path: "/jobs", summary: "List scheduled jobs: schedule, next and last run, result",
      hx: { readOnly: true, scope: "read" }, query: { pattern: { ...string, pattern: PATTERN.source } },
      response: { type: "array", items: { type: "object", properties: jobProps } },
      handler: ({ url, request, pluginJobs }) => answer(async () => {
        const pattern = url.searchParams.get("pattern") ?? undefined;
        if (pattern !== undefined && !PATTERN.test(pattern)) fail(400, "Invalid timer pattern");
        const timers = await handlers.list(pattern, request.signal) as Job[];
        const match = pattern === undefined ? undefined : globRegex(pattern) ?? fail(400, "Invalid timer pattern");
        const own = (pluginJobs?.list() ?? []).filter((job) => !match || match.test(job.name)).map(pluginRow);
        return own.length ? [...timers, ...own].sort((a, b) => a.timer.localeCompare(b.timer)) : timers;
      }) },
    { action: "status", method: "GET", path: "/jobs/status", summary: "Get a scheduled job, its service's state and whether jobs run allows it",
      hx: { readOnly: true, scope: "read" }, query: { timer: timerSchema }, requiredQuery: ["timer"], response: statusSchema,
      handler: ({ url, request, pluginJobs }) => answer(async () => {
        const timer = url.searchParams.get("timer") ?? undefined;
        const job = pluginJob(pluginJobs, timer);
        return job ? pluginStatus(job) : handlers.status(timer, request.signal);
      }) },
    { action: "run", method: "POST", path: "/jobs/run", summary: "Run an allowlisted timer's oneshot service now (never retried)",
      hx: { readOnly: false, scope: "actions", confirm: true },
      body: { type: "object", properties: { timer: timerSchema, confirm: { type: "boolean" } }, required: ["timer"] },
      response: { type: "object", properties: { ok: { type: "boolean" }, timer: string, service: string, disposition: string, status: statusSchema } },
      handler: ({ request, pluginJobs }) => answer(async () => await runPluginJob(request, pluginJobs) ?? handlers.run(request)) },
  ]);
}

/** Loading this file by path (`{"modules": [".../jobs/index.ts"]}`) serves the plugin with no timers allowed to run. */
export const procedures = jobsPlugin(realJobsDeps());
