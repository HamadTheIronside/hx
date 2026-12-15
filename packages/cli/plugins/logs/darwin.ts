// Plugin `logs` on macOS: the unified log (`/usr/bin/log`) instead of the systemd journal, same procedures and
// safety model. A unit names one log producer: with a dot it is a subsystem (`com.apple.sharing` matches
// `subsystem == "com.apple.sharing"`), without one a process (`logger` matches `process == "logger"`, the
// executable's file name). Names are restricted to letters, digits, `_`, `.` and `-`, so the predicate built from
// them cannot carry quotes or operators. A launchd job's StandardOutPath/StandardErrorPath files are not in the
// unified log; only what a process sends through os_log, syslog(3) or logger(1) is.
import { checkInput, logsProcedures, logsSettings, type JournalLine, type LogInput, type LogsDeps, type LogSource, type LogsSettings } from "./index.ts";

const NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

/** A unit as given: a process name, or a subsystem when it contains a dot; undefined unless it is safe in a predicate. */
export function darwinUnitName(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 255 && NAME.test(value) ? value : undefined;
}

/** The predicate selecting one unit's entries, and at most `priority` (syslog numbering) when given. */
export function darwinPredicate(unit: string, priority?: number): string {
  if (!darwinUnitName(unit)) throw new Error(`unsafe unit ${JSON.stringify(unit)}`);
  const match = `${unit.includes(".") ? "subsystem" : "process"} == "${unit}"`;
  if (priority === undefined || priority >= 7) return match;
  // Unified log types by syslog priority: fault 2, error 3, default 5, info 6, debug 7. Fault is the most severe
  // type, so 0 to 2 all select faults.
  const types = ["fault", ...(priority >= 3 ? ["error"] : []), ...(priority >= 5 ? ["default"] : []), ...(priority >= 6 ? ["info"] : [])];
  return `${match} AND (${types.map(type => `messageType == ${type}`).join(" OR ")})`;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** `log show` window start: `--last` for a relative since (`log` takes minutes, hours or days), `--start` for a date. */
function window(since: string | undefined): string[] {
  if (since === undefined) return ["--last", `${DEFAULT_WINDOW_MINUTES}m`];
  const relative = /^(\d+)([smhdw])$/.exec(since);
  if (relative) {
    const n = Number(relative[1]);
    const unit = relative[2]!;
    return ["--last", unit === "s" ? `${Math.ceil(n / 60)}m` : unit === "w" ? `${n * 7}d` : `${n}${unit}`];
  }
  const [, date, time = "00:00:00", utc] = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2})?)(Z)?)?$/.exec(since)!;
  return ["--start", `${date} ${time.length === 5 ? `${time}:00` : time}${utc ? "+0000" : ""}`];
}

/** Without since a read covers this many minutes: `log show` cannot return only the last entries, it scans a window. */
export const DEFAULT_WINDOW_MINUTES = 60;

/** `/usr/bin/log` argv for one allowed unit: `show` over a window for a read, `stream` (new entries only) for a follow. */
export function darwinLogArgv(input: LogInput, unit: string, follow: boolean): string[] {
  const { since, priority } = checkInput(input);
  const predicate = ["--predicate", darwinPredicate(unit, priority)];
  const all = priority === undefined || priority >= 7;
  if (follow) return ["/usr/bin/log", "stream", "--style", "ndjson", "--level", all ? "debug" : priority >= 6 ? "info" : "default", ...predicate];
  return ["/usr/bin/log", "show", "--style", "ndjson", ...(all ? ["--info", "--debug"] : priority >= 6 ? ["--info"] : []), ...window(since), ...predicate];
}

const PRIORITY: Record<string, number> = { Fault: 2, Error: 3, Default: 5, Info: 6, Debug: 7 };

/** `2026-12-15 10:00:00.123456+0100` as an ISO instant; undefined when it is not that shape. */
export function darwinTimestamp(value: unknown): string | undefined {
  const m = typeof value === "string" ? /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d+))?([+-]\d{2})(\d{2})$/.exec(value) : null;
  if (!m) return undefined;
  const date = new Date(`${m[1]}T${m[2]}.${(m[3] ?? "").padEnd(3, "0").slice(0, 3)}${m[4]}:${m[5]}`);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

/** One `log --style ndjson` line as an entry, `unit` being the entry's subsystem or process as the unit names it;
 * undefined for anything but a log event (the `Filtering the log data` banner, the closing count, activities). */
export function parseDarwinLine(raw: string, unit: string): JournalLine | undefined {
  let row: Record<string, unknown>;
  try { row = JSON.parse(raw); }
  catch { return undefined; }
  if (!row || typeof row !== "object" || Array.isArray(row)) return undefined;
  if (row.eventType !== undefined && row.eventType !== "logEvent") return undefined;
  const timestamp = darwinTimestamp(row.timestamp);
  if (typeof row.eventMessage !== "string" || !timestamp) return undefined;
  const process = typeof row.processImagePath === "string" ? row.processImagePath.slice(row.processImagePath.lastIndexOf("/") + 1)
    : typeof row.process === "string" ? row.process : "";
  const name = unit.includes(".") ? (typeof row.subsystem === "string" ? row.subsystem : "") : process;
  return { timestamp, unit: name, priority: typeof row.messageType === "string" ? PRIORITY[row.messageType] ?? null : null, message: row.eventMessage };
}

export const unifiedLogSource: LogSource = {
  unitName: darwinUnitName,
  unitRule: "a process name, or a subsystem when it contains a dot (letters, digits, _ . - only)",
  invalidUnit: "Invalid unit (a process name or subsystem: letters, digits, _ . - only)",
  exampleUnit: "logger",
  noun: "log",
  argv: darwinLogArgv,
  parse: parseDarwinLine,
  tail: true,
  denied: /admin|permission|not permitted|access/i,
  hint: "; the host user must be an administrator to read the unified log",
  followFailed: "Log follow failed",
};

/** The logs plugin on macOS: the same procedures as on Linux, over the unified log. */
export function logsDarwinPlugin(deps: LogsDeps, settings?: LogsSettings) {
  return logsProcedures(deps, logsSettings(settings, unifiedLogSource), unifiedLogSource);
}
