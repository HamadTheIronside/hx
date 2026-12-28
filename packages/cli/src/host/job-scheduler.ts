// Scheduled jobs that plugin files declare (`export const jobs`): validated when the config loads, run in the host
// process. State is in memory only; no retries, and a job never overlaps itself.
import type { PluginJob, PluginJobs, PluginJobState } from "@hx-exec/sdk";

/** No dots: a plugin job can never be taken for a `<name>.timer`. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const RANGES: readonly (readonly [number, number])[] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
/** Far enough for 29 February; an expression with no match by then has none. */
const HORIZON_MS = 9 * 366 * 86_400_000;
/** The longest single sleep, so a suspended machine or a changed clock is noticed. */
const MAX_SLEEP_MS = 60_000;

/** One cron field (`*`, `5`, `1-5`, lists, `/step`) as the set of values it matches. */
function field(text: string, min: number, max: number): Set<number> | undefined {
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const match = /^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!match) return undefined;
    const [, from, to, step] = match;
    if (step !== undefined && from !== undefined && to === undefined) return undefined;
    const first = from === undefined ? min : Number(from);
    const last = from === undefined ? max : Number(to ?? from);
    const by = Number(step ?? 1);
    if (by < 1 || first < min || last > max || first > last) return undefined;
    for (let value = first; value <= last; value += by) values.add(value);
  }
  return values;
}

/**
 * A five-field cron expression (minute hour day month weekday, host local time) as "the first matching time after
 * `after`". As in cron, when both day and weekday are restricted either one matches. Undefined when invalid or
 * when it never matches.
 */
export function cronSchedule(expression: string): ((after: number) => number) | undefined {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return undefined;
  const sets = fields.map((text, i) => field(text, ...RANGES[i]!));
  if (sets.some(set => !set)) return undefined;
  const [minutes, hours, days, months, weekdays] = sets as Set<number>[];
  if (weekdays!.has(7)) weekdays!.add(0);
  const either = !fields[2]!.startsWith("*") && !fields[4]!.startsWith("*");
  const find = (after: number) => {
    let at = new Date((Math.floor(after / 60_000) + 1) * 60_000);
    while (at.getTime() - after < HORIZON_MS) {
      const day = days!.has(at.getDate());
      const weekday = weekdays!.has(at.getDay());
      if (!months!.has(at.getMonth() + 1) || !(either ? day || weekday : day && weekday)) at.setHours(24, 0, 0, 0);
      else if (!hours!.has(at.getHours())) at = new Date(at.getTime() + (60 - at.getMinutes()) * 60_000);
      else if (!minutes!.has(at.getMinutes())) at = new Date(at.getTime() + 60_000);
      else return at.getTime();
    }
    return undefined;
  };
  return find(0) === undefined ? undefined : after => find(after)!;
}

export function validJob(job: PluginJob) {
  return !!job && typeof job.name === "string" && NAME.test(job.name) && typeof job.summary === "string" &&
    !!job.summary.trim() && !/[\p{Cc}\p{Cf}]/u.test(job.summary) && typeof job.schedule === "string" &&
    !!cronSchedule(job.schedule) && typeof job.run === "function";
}

export interface JobClock {
  now(): number;
  /** Resolves after `ms`, or as soon as `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

/** Run `jobs` on their schedules until `signal` aborts. `stopped` then waits for the runs in progress. */
export function scheduleJobs(jobs: readonly PluginJob[], clock: JobClock, signal: AbortSignal, log: (line: string) => void) {
  const running = new Set<Promise<void>>();
  const entries = new Map(jobs.map(job => {
    const state: PluginJobState = { name: job.name, summary: job.summary, schedule: job.schedule, running: false,
      nextRunAt: null, lastRunAt: null, durationMs: null, result: null };
    return [job.name, { job, state, next: cronSchedule(job.schedule)! }];
  }));

  /** False when the job cannot start: it is already running, or the host is stopping. */
  function start(name: string): boolean {
    const entry = entries.get(name);
    if (!entry || entry.state.running || signal.aborted) return false;
    const { job, state } = entry;
    const startedAt = clock.now();
    Object.assign(state, { running: true, lastRunAt: startedAt, durationMs: null, result: null });
    const finish = (result: "ok" | "failed") => Object.assign(state, { running: false, result, durationMs: clock.now() - startedAt });
    const run: Promise<void> = Promise.resolve().then(() => job.run(signal)).then(
      () => { finish("ok"); },
      (error: unknown) => {
        finish("failed");
        log(`ERROR job ${name} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      }).finally(() => running.delete(run));
    running.add(run);
    return true;
  }

  const loops = [...entries.values()].map(async ({ job, state, next }) => {
    while (!signal.aborted) {
      const due = next(clock.now());
      state.nextRunAt = due;
      while (!signal.aborted && clock.now() < due) await clock.sleep(Math.min(due - clock.now(), MAX_SLEEP_MS), signal);
      start(job.name);
    }
  });

  return {
    list: () => [...entries.values()].map(entry => ({ ...entry.state })),
    run: start,
    stopped: async () => { await Promise.all(loops); await Promise.all(running); },
  } satisfies PluginJobs & { stopped(): Promise<void> };
}
