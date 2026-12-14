// Auto-update policy: opt-in, from the `update` block of the client config file. Pure functions of
// the config and an injected clock.
import { HxError } from "../tailnet-inventory.ts";

export const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export type Day = (typeof DAYS)[number];

export interface UpdateWindow {
  /** Minutes after local midnight in `timeZone`; `end` may be smaller than `start` (spans midnight). */
  start: number;
  end: number;
  /** Days the window may open on (the day at the time of the check); all days when absent. */
  days?: Day[];
  timeZone: string;
}

export interface UpdatePolicy {
  auto: boolean;
  channel: string;
  intervalMs: number;
  window?: UpdateWindow;
}

const HOUR = 3600_000;
export const MIN_INTERVAL_MS = HOUR;
export const MAX_INTERVAL_MS = 30 * 24 * HOUR;
export const DEFAULT_POLICY: UpdatePolicy = { auto: false, channel: "stable", intervalMs: 24 * HOUR };

export function parseDuration(text: unknown): number | undefined {
  const m = typeof text === "string" ? /^(\d{1,4})(m|h|d)$/.exec(text) : null;
  if (!m) return undefined;
  return Number(m[1]) * { m: 60_000, h: HOUR, d: 24 * HOUR }[m[2] as "m" | "h" | "d"];
}

const clock = (text: unknown): number | undefined => {
  const m = typeof text === "string" ? /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text) : null;
  return m ? Number(m[1]) * 60 + Number(m[2]) : undefined;
};

function validZone(zone: string): boolean {
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return true; } catch { return false; }
}

/** Absent block: auto-update off. Anything present must be valid; a typo never silently enables or disables updates. */
export function parseUpdatePolicy(raw: unknown, where: string): UpdatePolicy {
  if (raw === undefined) return DEFAULT_POLICY;
  const bad = (why: string): never => { throw new HxError(`${where}: update.${why}`); };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new HxError(`${where}: update must be an object`);
  const { auto = false, channel = "stable", checkInterval = "24h", window, ...extra } = raw as Record<string, unknown>;
  if (Object.keys(extra).length) bad(`${Object.keys(extra)[0]} is unknown (expected auto, channel, checkInterval, window)`);
  if (typeof auto !== "boolean") bad("auto must be true or false");
  if (typeof channel !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(channel)) bad("channel must be a channel name such as stable");
  const intervalMs = parseDuration(checkInterval);
  if (intervalMs === undefined || intervalMs < MIN_INTERVAL_MS || intervalMs > MAX_INTERVAL_MS) bad("checkInterval must be a duration such as 6h or 1d, between 1h and 30d");
  const policy: UpdatePolicy = { auto: auto as boolean, channel: channel as string, intervalMs: intervalMs! };
  if (window === undefined) return policy;
  if (!window || typeof window !== "object" || Array.isArray(window)) bad("window must be an object");
  const { start, end, days, timeZone = "UTC", ...rest } = window as Record<string, unknown>;
  if (Object.keys(rest).length) bad(`window.${Object.keys(rest)[0]} is unknown (expected start, end, days, timeZone)`);
  const s = clock(start), e = clock(end);
  if (s === undefined || e === undefined) bad("window.start and window.end must be HH:MM");
  if (s === e) bad("window.start and window.end must differ");
  if (typeof timeZone !== "string" || !validZone(timeZone)) bad("window.timeZone must be an IANA time zone such as UTC or Asia/Tokyo");
  if (days !== undefined && (!Array.isArray(days) || !days.length || days.some((d) => !DAYS.includes(d as Day)))) bad(`window.days must list days from ${DAYS.join(", ")}`);
  return { ...policy, window: { start: s!, end: e!, timeZone: timeZone as string, ...(days ? { days: [...new Set(days as Day[])] } : {}) } };
}

/** Local weekday and minute of day at `now` in the window's time zone. */
function localTime(now: number, timeZone: string): { day: Day; minute: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(now));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return { day: get("weekday").slice(0, 3).toLowerCase() as Day, minute: Number(get("hour")) * 60 + Number(get("minute")) };
}

export function inWindow(window: UpdateWindow | undefined, now: number): boolean {
  if (!window) return true;
  const { day, minute } = localTime(now, window.timeZone);
  if (window.days && !window.days.includes(day)) return false;
  return window.start < window.end ? minute >= window.start && minute < window.end : minute >= window.start || minute < window.end;
}

/** An automatic check is due when enabled, inside the window and the last check is at least one interval old. */
export function autoDue(policy: UpdatePolicy, lastCheck: number | undefined, now: number): boolean {
  return policy.auto && inWindow(policy.window, now) && (lastCheck === undefined || now - lastCheck >= policy.intervalMs || now < lastCheck);
}
