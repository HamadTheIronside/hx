// Plugin `logs`: the systemd journal of units the owner allows, read or followed. Safe by default: with no
// `units` in settings every request is refused, a request always names one allowed unit (never the whole
// journal), and every message is redacted and has its terminal controls escaped before it leaves the host.
// The wire shape matches the fleet's builtin logs.read / logs.follow, so the same client commands work on both.
import { defineModule } from "@hx-exec/sdk";
import { MAX_LINES, SINCE, UNIT } from "../../src/machine-wire.ts";
import { realLogsDeps } from "./io.ts";
import { compilePatterns, escapeControls, safeMessage } from "./redact.ts";

/** Lines of a command's stdout as they arrive; throws when it fails. Stops (and kills it) when `signal` aborts. */
export type JournalRunner = (argv: string[], signal: AbortSignal) => AsyncIterable<string>;

export interface LogsDeps {
  now?: () => number;
  run: JournalRunner;
  /** A signal that aborts after `ms`: the read deadline and the follow cap. */
  deadline: (ms: number) => AbortSignal;
  /** Calls `tick` every `ms` until the returned function is called: the follow keep-alive. */
  every: (ms: number, tick: () => void) => () => void;
}

export interface LogsSettings {
  /** Units whose journal may be read (`nginx` means `nginx.service`). Default none: every request is refused. */
  units?: string[];
  /** Extra regular expressions (JavaScript syntax, case-sensitive) whose matches are redacted, after the built-in ones. */
  redact?: string[];
}

export interface LogsConfig { units: string[]; redact: RegExp[] }
export type JournalLine = { timestamp: string; unit: string; priority: number | null; message: string };
export interface LogInput { unit?: string; since?: string; lines?: number; grep?: string; priority?: number }

/** Deadline of a read. */
export const READ_MS = 10_000;
/** A follow ends after five minutes or this many journal entries, whichever comes first. */
export const FOLLOW_MS = 5 * 60_000;
export const FOLLOW_MAX_ENTRIES = MAX_LINES;
/** Keep-alive comment interval: well inside the public host's 45-second idle timeout. */
export const PING_MS = 15_000;
export const DEFAULT_LINES = 200;
export const MAX_UNITS = 256;

class LogsError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
const fail = (status: number, message: string): never => { throw new LogsError(status, message); };

const types = /\.(?:service|socket|target|device|mount|automount|swap|timer|path|slice|scope)$/;
/** A unit name as journalctl matches it: a bare name means `<name>.service`; globs and templates are refused. */
export function unitName(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 255 || !UNIT.test(value)) return undefined;
  const name = types.test(value) ? value : `${value}.service`;
  if (name.length > 255 || (name.includes("@") && !types.test(name.slice(name.indexOf("@")))) || /@\.[a-z]+$/.test(name)) return undefined;
  return name;
}

/** What differs between log backends (the systemd journal, the macOS unified log): unit names, the command and its lines. */
export interface LogSource {
  /** A unit as settings and requests name it, normalised; undefined when invalid. */
  unitName: (value: unknown) => string | undefined;
  /** Settings error text for an invalid unit. */
  unitRule: string;
  /** Request error text for an invalid unit. */
  invalidUnit: string;
  exampleUnit: string;
  /** The log as the 403 names it ("no unit's journal may be read"). */
  noun: string;
  argv: (input: LogInput, unit: string, follow: boolean) => string[];
  parse: (raw: string, unit: string) => JournalLine | undefined;
  /** The command prints a time window oldest first rather than the last `lines` entries, so a read keeps the newest. */
  tail: boolean;
  /** When a failure's text matches `denied`, `hint` is appended to the 502. */
  denied: RegExp;
  hint: string;
  followFailed: string;
}

/** Validated settings, units normalised; throws a clear Error on unknown keys, bad types, bad units or unsafe patterns. */
export function logsSettings(value: unknown, source: LogSource = journalSource): LogsConfig {
  if (value === undefined) return { units: [], redact: [] };
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("logs settings must be an object");
  const input = value as Record<string, unknown>;
  const known = ["units", "redact"];
  const unknown = Object.keys(input).filter(key => !known.includes(key));
  if (unknown.length) throw new Error(`logs settings: unknown key ${unknown.join(", ")} (known: ${known.join(", ")})`);
  const units: string[] = [];
  if (input.units !== undefined) {
    if (!Array.isArray(input.units)) throw new Error("logs settings: units must be an array of unit names");
    if (input.units.length > MAX_UNITS) throw new Error(`logs settings: at most ${MAX_UNITS} units`);
    for (const raw of input.units) {
      const name = source.unitName(raw);
      if (!name) throw new Error(`logs settings: units entries must be ${source.unitRule}, got ${JSON.stringify(raw)}`);
      if (!units.includes(name)) units.push(name);
    }
  }
  return { units, redact: compilePatterns(input.redact) };
}

const example = (unit: string) => `{"plugins": ["logs"], "settings": {"logs": {"units": [${JSON.stringify(unit)}]}}}`;

/** The unit a request may read, or a 4xx: nothing is readable until the owner lists units. */
function allowedUnit(raw: string | undefined, allowed: readonly string[], source: LogSource): string {
  const unit = raw === undefined ? undefined : source.unitName(raw);
  if (!allowed.length)
    return fail(403, `no unit's ${source.noun} may be read on this host yet; allow units in its host config, e.g. ${example(unit ?? source.exampleUnit)}, and restart hx host --config <file>`);
  if (raw === undefined && allowed.length === 1) return allowed[0]!;
  if (raw === undefined) return fail(400, `unit is required: name one of ${allowed.join(", ")}`);
  if (!unit) return fail(400, source.invalidUnit);
  if (!allowed.includes(unit))
    return fail(403, `unit ${unit} is not allowed on this host (allowed: ${allowed.join(", ")}); add ${JSON.stringify(unit)} to "settings": {"logs": {"units": [...]}} in its host config`);
  return unit;
}

/** The query values besides the unit, validated (a 400 otherwise). */
export function checkInput(input: LogInput): Required<Pick<LogInput, "lines">> & LogInput {
  const { since, lines = DEFAULT_LINES, grep, priority } = input;
  if (!Number.isInteger(lines) || lines < 1 || lines > MAX_LINES) fail(400, `lines must be 1–${MAX_LINES}`);
  if (since !== undefined && !SINCE.test(since)) fail(400, "Invalid since (use e.g. 1h or a date)");
  if (grep !== undefined && (!grep.length || grep.length > 256)) fail(400, "Invalid grep");
  if (priority !== undefined && (!Number.isInteger(priority) || priority < 0 || priority > 7)) fail(400, "priority must be 0–7");
  return { ...input, lines };
}

/** journalctl argv for one allowed unit, after validating the other query values. */
export function journalArgv(input: LogInput, unit: string, follow: boolean): string[] {
  const { since, lines, priority } = checkInput(input);
  return ["journalctl", "--system", "--no-pager", "-o", "json", "--output-fields=MESSAGE,PRIORITY,_SYSTEMD_UNIT,UNIT", `--lines=${lines}`,
    `--unit=${unit}`,
    ...(since === undefined ? [] : [`--since=${/^\d+[smhdw]$/.test(since) ? "-" : ""}${since}`]),
    ...(priority === undefined ? [] : [`--priority=${priority}`]),
    ...(follow ? ["--follow"] : [])];
}

/** One `journalctl -o json` line as it was logged (MESSAGE may be a byte array); undefined when unusable. */
export function parseJournalLine(raw: string): JournalLine | undefined {
  let row: Record<string, unknown>;
  try { row = JSON.parse(raw); }
  catch { return undefined; }
  if (!row || typeof row !== "object") return undefined;
  const bytes = row.MESSAGE;
  const message = typeof bytes === "string" ? bytes
    : Array.isArray(bytes) && bytes.every(c => Number.isInteger(c) && c >= 0 && c <= 255) ? new TextDecoder().decode(Uint8Array.from(bytes as number[]))
    : undefined;
  const date = new Date(Number(row.__REALTIME_TIMESTAMP) / 1000);
  if (message === undefined || !Number.isFinite(date.getTime())) return undefined;
  return { timestamp: date.toISOString(), unit: typeof row._SYSTEMD_UNIT === "string" ? row._SYSTEMD_UNIT : typeof row.UNIT === "string" ? row.UNIT : "",
    priority: typeof row.PRIORITY === "string" && /^[0-7]$/.test(row.PRIORITY) ? Number(row.PRIORITY) : null, message };
}

/** What leaves the host: redacted and escaped. `grep` then matches this text, never the raw message, so a
 * search cannot be used to probe what was redacted. */
export const safeLine = (line: JournalLine, config: LogsConfig): JournalLine =>
  ({ ...line, unit: escapeControls(line.unit).slice(0, 255), message: safeMessage(line.message, config.redact) });

function query(url: URL): LogInput {
  const one = (name: string) => {
    const values = url.searchParams.getAll(name);
    if (values.length > 1) fail(400, `Repeated ${name}`);
    return values[0];
  };
  const number = (name: string) => {
    const value = one(name);
    if (value === undefined) return undefined;
    if (!/^\d{1,6}$/.test(value)) fail(400, `Invalid ${name}`);
    return Number(value);
  };
  return { unit: one("unit"), since: one("since"), lines: number("lines"), grep: one("grep"), priority: number("priority") };
}

const string = { type: "string" };
const journal = { type: "object", properties: { timestamp: string, unit: string, priority: { type: ["integer", "null"] }, message: string } };
const querySchema = { unit: { ...string, pattern: UNIT.source, maxLength: 255 }, since: { ...string, pattern: SINCE.source },
  lines: { type: "integer", minimum: 1, maximum: MAX_LINES }, grep: { ...string, minLength: 1, maxLength: 256 }, priority: { type: "integer", minimum: 0, maximum: 7 } };
const read = { readOnly: true, scope: "read" };

const errorResponse = (error: unknown) => {
  if (error instanceof LogsError) return Response.json({ error: error.message }, { status: error.status });
  throw error;
};

const encoder = new TextEncoder();
const PING = encoder.encode(": ping\n\n");

/** Server-sent events: `message` per line, a `: ping` comment every PING_MS, `error` when the journal fails.
 * A client disconnect (request signal or stream cancel) stops the pings and the journalctl child. */
function eventStream(open: (signal: AbortSignal) => AsyncIterable<JournalLine>, requestSignal: AbortSignal, deps: LogsDeps, failed: string) {
  const FOLLOW_FAILED = encoder.encode(`event: error\ndata: ${JSON.stringify({ error: failed })}\n\n`);
  const stop = new AbortController();
  const signal = AbortSignal.any([requestSignal, stop.signal]);
  const iterator = open(signal)[Symbol.asyncIterator]();
  let stopPing = () => {};
  const clear = () => { stopPing(); stop.abort(); };
  signal.addEventListener("abort", () => stopPing(), { once: true });
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      stopPing = deps.every(PING_MS, () => {
        try { if (!signal.aborted && (controller.desiredSize ?? 0) > 0) controller.enqueue(PING); }
        catch { stopPing(); }
      });
    },
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (stop.signal.aborted) return;
        if (next.done) { clear(); controller.close(); }
        else controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(next.value)}\n\n`));
      } catch {
        if (!stop.signal.aborted) {
          clear();
          controller.enqueue(FOLLOW_FAILED);
          controller.close();
        }
      }
    },
    async cancel() { clear(); await iterator.return?.(); },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" } });
}

export const journalSource: LogSource = {
  unitName, unitRule: "exact systemd unit names (no globs or templates)", invalidUnit: "Invalid systemd unit", exampleUnit: "nginx.service",
  noun: "journal", argv: journalArgv, parse: raw => parseJournalLine(raw), tail: false,
  denied: /permission|access/i, hint: "; the host user must be able to read the system journal (e.g. the systemd-journal group)",
  followFailed: "Journal follow failed",
};

export function logsPlugin(deps: LogsDeps, settings?: LogsSettings) {
  return logsProcedures(deps, logsSettings(settings), journalSource);
}

/** logs.read and logs.follow over one log source: the wire shape is the same whatever the source. */
export function logsProcedures(deps: LogsDeps, config: LogsConfig, source: LogSource) {

  /** Safe journal lines of one unit: a read stops at its deadline (an error), a follow at its cap (the end). */
  const matches = (line: JournalLine | undefined, input: LogInput): line is JournalLine =>
    line !== undefined && (input.grep === undefined || line.message.includes(input.grep));

  async function* lines(argv: string[], input: LogInput, unit: string, signal: AbortSignal, follow: boolean): AsyncGenerator<JournalLine> {
    const bounded = AbortSignal.any([signal, deps.deadline(follow ? FOLLOW_MS : READ_MS)]);
    const limit = follow ? FOLLOW_MAX_ENTRIES : (input.lines ?? DEFAULT_LINES);
    const seconds = source.tail && input.since?.match(/^(\d+)s$/);
    const cutoff = seconds ? (deps.now ?? Date.now)() - Number(seconds[1]) * 1000 : undefined;
    const safe = (raw: string) => {
      const parsed = source.parse(raw, unit);
      if (!parsed || (cutoff !== undefined && Date.parse(parsed.timestamp) < cutoff)) return;
      if (input.priority !== undefined && (parsed.priority === null || parsed.priority > input.priority)) return;
      return safeLine(parsed, config);
    };
    let count = 0;
    try {
      if (source.tail && !follow) {
        // The newest `limit` entries of the window are scanned, then grep filters them, as journalctl --lines does.
        const newest: JournalLine[] = [];
        for await (const raw of deps.run(argv, bounded)) {
          bounded.throwIfAborted();
          const line = safe(raw);
          if (line && newest.push(line) > limit) newest.shift();
        }
        bounded.throwIfAborted();
        for (const line of newest) if (matches(line, input)) yield line;
        return;
      }
      for await (const raw of deps.run(argv, bounded)) {
        bounded.throwIfAborted();
        const line = safe(raw);
        if (matches(line, input)) yield line;
        if (++count >= limit) return;
      }
      bounded.throwIfAborted();
    } catch (error) {
      if (follow && bounded.aborted) return;
      if (signal.aborted) throw error;
      if (bounded.aborted) fail(504, `${source.noun} read timed out after ${READ_MS / 1000}s`);
      const detail = safeMessage(error instanceof Error ? error.message : String(error)).slice(0, 300);
      fail(502, `${source.noun} read failed: ${detail}${source.denied.test(detail) ? source.hint : ""}`);
    }
  }

  const prepare = (url: URL, follow: boolean) => {
    const input = query(url);
    const unit = allowedUnit(input.unit, config.units, source);
    if (source.tail && follow && input.since !== undefined) fail(400, "macOS log stream only follows new entries. Read with --since separately, then follow without --since.");
    return { input, unit, argv: source.argv(input, unit, follow) };
  };

  return defineModule("logs", [
    {
      action: "read",
      summary: "Read redacted logs. Specify a unit when multiple units are allowed",
      method: "GET",
      path: "/logs",
      hx: read,
      query: querySchema,
      response: { type: "array", items: journal },
      handler: async ({ url, request }): Promise<JournalLine[] | Response> => {
        try {
          const { input, unit, argv } = prepare(url, false);
          const out: JournalLine[] = [];
          for await (const line of lines(argv, input, unit, request.signal, false)) out.push(line);
          return out;
        } catch (error) { return errorResponse(error); }
      },
    },
    {
      action: "follow",
      summary: "Follow redacted logs for one allowed unit (up to five minutes, macOS streams new entries only)",
      method: "GET",
      path: "/logs/follow",
      hx: read,
      query: querySchema,
      stream: true,
      response: journal,
      handler: async ({ url, request }): Promise<Response> => {
        try {
          const { input, unit, argv } = prepare(url, true);
          return eventStream(signal => lines(argv, input, unit, signal, true), request.signal, deps, source.followFailed);
        } catch (error) { return errorResponse(error); }
      },
    },
  ]);
}

/** Loading this file by path (`{"modules": [".../logs/index.ts"]}`) serves the plugin on the real machine,
 * with no unit allowed: every request is refused until a host config names units. */
export const procedures = logsPlugin(realLogsDeps());
