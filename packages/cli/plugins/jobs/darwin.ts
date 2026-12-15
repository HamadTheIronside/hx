// Plugin `jobs` on macOS: scheduled launchd jobs (StartInterval or StartCalendarInterval) of the host user's launch
// agents, found in ~/Library/LaunchAgents and /Library/LaunchAgents and read with plutil, joined with launchctl print
// in the user's domain (gui/<uid>). A timer is an exact launchd label. jobs.run kicks an allowlisted, loaded, idle,
// non-KeepAlive job once (`launchctl kickstart`, never retried), then one re-read must show a new run.
// launchd reports no next or last run time, so nextRunAt, lastRunAt and durationMs are null.
import { activeState, globRegex, LAUNCHCTL, launchdJob, normalizeLabel, type LaunchdJob } from "../svc/darwin.ts";
import { READ_TIMEOUT_MS, RUN_TIMEOUT_MS, fail, jobsProcedures, jobsSettings, notAllowed, reason, runRequest,
  type Job, type JobResult, type JobStatus, type JobsDeps, type JobsRun } from "./index.ts";

export interface JobsDarwinDeps extends JobsDeps {
  /** The host user's id: its launchd domain is gui/<uid>. */
  uid: number;
  /** Paths of the launch agent plists to consider, in precedence order (the user's own first). */
  plists(signal: AbortSignal): Promise<string[]>;
}

export const PLUTIL = "/usr/bin/plutil";
const NOT_FOUND = 113;
const MISSING = /could not find service|not found/i;
const DENIED = /not permitted|permission denied|not privileged|insufficient privileges/i;
const MAX_TIMERS = 1024;

/** The parts of a launch agent plist jobs reads. */
export interface AgentPlist {
  label: string;
  schedule: string;
  keepAlive: boolean;
}

const printable = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 512);
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const CALENDAR_KEYS = ["Month", "Day", "Weekday", "Hour", "Minute"];

/** A plist (as plutil's JSON) that launchd runs on a schedule, or undefined. */
export function agentPlist(json: unknown): AgentPlist | undefined {
  if (!isRecord(json)) return undefined;
  const label = normalizeLabel(json.Label);
  if (!label) return undefined;
  const parts: string[] = [];
  const interval = json.StartInterval;
  if (typeof interval === "number" && Number.isSafeInteger(interval) && interval > 0) parts.push(`StartInterval=${interval}`);
  const calendar = json.StartCalendarInterval;
  for (const entry of Array.isArray(calendar) ? calendar : calendar === undefined ? [] : [calendar]) {
    if (!isRecord(entry)) continue;
    const keys = CALENDAR_KEYS.filter((key) => typeof entry[key] === "number").map((key) => `${key}=${entry[key]}`);
    parts.push(`StartCalendarInterval={${keys.join(", ")}}`);
  }
  if (!parts.length) return undefined;
  return { label, schedule: printable(parts.join("; ")), keepAlive: json.KeepAlive === true || isRecord(json.KeepAlive) };
}

/** Why jobs.run would not kick this job now, or null. */
export function darwinRunBlocked(label: string, job: LaunchdJob | undefined, plist: AgentPlist): string | null {
  if (!job) return `${label} is not loaded`;
  if (plist.keepAlive) return `${label} is a KeepAlive job; use svc for long-running jobs`;
  if (job.running || job.state === "spawn scheduled") return `${label} is already running`;
  return null;
}

const resultOf = (job: LaunchdJob | undefined): JobResult =>
  !job ? "unknown" : job.running ? "running" : job.lastExit !== null ? (job.lastExit === 0 ? "ok" : "failed") : job.signal ? "failed" : "unknown";

export function jobsDarwinPlugin(deps: JobsDarwinDeps, settings?: unknown) {
  const allowed = new Set(jobsSettings(settings, normalizeLabel, "exact launchd labels (no globs)").timers);
  if (!Number.isSafeInteger(deps.uid) || deps.uid < 0) throw new Error(`jobs: invalid user id ${deps.uid}`);
  const domain = `gui/${deps.uid}`;
  const starting = new Set<string>();

  async function exec(argv: string[], signal: AbortSignal, ms: number, what: string): Promise<JobsRun> {
    const deadline = deps.deadline(ms);
    try { return await deps.run(argv, AbortSignal.any([signal, deadline])); }
    catch (error) {
      if (deadline.aborted && !signal.aborted) return fail(504, `${what} timed out after ${ms / 1000} s`);
      throw error;
    }
  }

  /** Scheduled agents by label; the first plist naming a label wins. An incomplete inventory must never look empty. */
  async function agents(signal: AbortSignal): Promise<AgentPlist[]> {
    const paths = await deps.plists(signal);
    if (paths.length > MAX_TIMERS) fail(502, `more than ${MAX_TIMERS} launch agent plists`);
    const read = await Promise.all(paths.map(async (path) => {
      const run = await exec([PLUTIL, "-convert", "json", "-o", "-", path], signal, READ_TIMEOUT_MS, `plutil ${path}`);
      if (run.code !== 0) return fail(502, "Incomplete launch agent inventory: plutil could not convert a property list");
      try { return agentPlist(JSON.parse(run.stdout)); }
      catch { return fail(502, "Incomplete launch agent inventory: invalid property list JSON"); }
    }));
    const seen = new Map<string, AgentPlist>();
    for (const plist of read) if (plist && !seen.has(plist.label)) seen.set(plist.label, plist);
    return [...seen.values()];
  }

  async function print(label: string, signal: AbortSignal): Promise<LaunchdJob | undefined> {
    const run = await exec([LAUNCHCTL, "print", `${domain}/${label}`], signal, READ_TIMEOUT_MS, `launchctl print ${label}`);
    if (run.code === NOT_FOUND || (run.code !== 0 && MISSING.test(run.stderr + run.stdout))) return undefined;
    if (run.code !== 0) return fail(502, `launchctl print ${label} failed (exit ${run.code}): ${reason(run.stderr || run.stdout)}`);
    return launchdJob(run.stdout);
  }

  async function collect(signal: AbortSignal, pattern?: string, only?: string) {
    const match = pattern === undefined ? undefined : globRegex(pattern) ?? fail(400, "Invalid timer pattern");
    const chosen = (await agents(signal)).filter((p) => (!only || p.label === only) && (!match || match.test(p.label)));
    const rows = await Promise.all(chosen.map(async (plist) => {
      const launchd = await print(plist.label, signal);
      const job: Job = { timer: plist.label, service: plist.label, enabled: !!launchd, schedule: plist.schedule,
        nextRunAt: null, lastRunAt: null, result: resultOf(launchd), durationMs: null };
      return { job, launchd, plist };
    }));
    return rows.sort((a, b) => a.job.timer.localeCompare(b.job.timer));
  }

  async function status(timer: string, signal: AbortSignal): Promise<JobStatus & { runs: number }> {
    const { job, launchd, plist } = (await collect(signal, undefined, timer))[0] ?? fail(404, `timer ${timer} not found in this user's launch agents`);
    return { ...job, load: launchd ? "loaded" : "not-loaded", active: launchd ? activeState(launchd) : "inactive",
      sub: launchd ? printable(launchd.state) : "", type: printable(launchd?.type ?? ""),
      allowed: allowed.has(timer), runBlocked: allowed.has(timer) ? darwinRunBlocked(timer, launchd, plist) : notAllowed(timer),
      runs: launchd?.runs ?? 0 };
  }
  const visible = ({ runs: _, ...rest }: JobStatus & { runs: number }): JobStatus => rest;

  async function runNow(request: Request) {
    const timer = await runRequest(request, normalizeLabel, "Invalid launchd label", allowed);
    if (starting.has(timer)) fail(409, `${timer} is already being started on this host`);
    starting.add(timer);
    try {
      const before = await status(timer, request.signal);
      if (before.runBlocked) fail(409, before.runBlocked);
      const what = `launchctl kickstart ${timer}`;
      const run = await exec([LAUNCHCTL, "kickstart", `${domain}/${timer}`], request.signal, RUN_TIMEOUT_MS, what);
      if (run.code !== 0) {
        const why = reason(run.stderr || run.stdout);
        if (DENIED.test(why)) fail(403, `${what}: permission denied (${why}); hx host runs as your launch agent and runs only jobs in ${domain}`);
        if (run.code === NOT_FOUND || MISSING.test(why)) fail(404, `${timer} is no longer loaded in ${domain} (${why})`);
        fail(502, `${what} failed (exit ${run.code})${why ? `: ${why}` : ""}`);
      }
      // One re-read, never a retry: a running instance or a higher spawn count is the evidence the run started.
      const after = await status(timer, request.signal).catch(() => undefined);
      const started = !!after && after.load === "loaded" && (after.result === "running" || after.runs > before.runs);
      if (!started) {
        return Response.json({ error: `no new run of ${timer} read back; check jobs status before trying again`,
          ...(after ? { status: visible(after) } : {}) }, { status: 502 });
      }
      return { ok: true, timer, service: timer, disposition: "started", status: visible(after) };
    } finally { starting.delete(timer); }
  }

  return jobsProcedures({
    list: async (pattern, signal) => (await collect(signal, pattern)).map((row) => row.job),
    status: async (raw, signal) => visible(await status(normalizeLabel(raw) ?? fail(400, "Invalid launchd label"), signal)),
    run: runNow,
  });
}
