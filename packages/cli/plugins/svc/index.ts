// Plugin `svc`: systemd services on this machine. svc.list and svc.status read any unit; svc.start, svc.stop and
// svc.restart change only units named in the host's allowlist (settings.svc.units, empty by default), each after
// confirm: true, with one `systemctl <action>` that is never retried, then one re-read of the unit's state.
// Same wire shape as the fleet's builtin svc procedures, so the same client commands work against either host.
import { defineModule } from "@hx-exec/sdk";
import { PATTERN, UNIT } from "../../src/machine-wire.ts";
import { realSvcDeps } from "./io.ts";

/** A finished systemctl call. */
export interface SvcRun { code: number; stdout: string; stderr: string }

export interface SvcDeps {
  /** Run argv (no shell); rejects when `signal` aborts or the output is too large. */
  run(argv: string[], signal: AbortSignal): Promise<SvcRun>;
  /** A fresh deadline of `ms`. */
  deadline(ms: number): AbortSignal;
  /** Milliseconds since the epoch. */
  now(): number;
  /** A fresh random UUID. */
  uuid(): string;
}

export interface SvcSettings {
  /** Units svc.start, svc.stop and svc.restart may change, exact names (`nginx` means `nginx.service`). Default none. */
  units?: string[];
}

export type SvcAction = "start" | "stop" | "restart";
export interface UnitStatus { unit: string; load: string; active: string; sub: string; description: string }

/** Deadline of one read (list-units, show). */
export const READ_TIMEOUT_MS = 10_000;
/** Deadline of one change: systemctl waits for the job; below the light host's 45 s idle timeout. */
export const CHANGE_TIMEOUT_MS = 30_000;
/** A restart is verified only when the new instance is seen within this window. */
export const VERIFY_WINDOW_MS = 5_000;

const SYSTEMCTL = ["systemctl", "--system", "--no-pager", "--no-ask-password"];
const PROPERTIES = "--property=Id,Names,LoadState,ActiveState,SubState,Description,InvocationID";
const TYPES = /\.(?:service|socket|target|device|mount|automount|swap|timer|path|slice|scope)$/;
const INVOCATION = /^[a-f0-9]{32}$/;

/** A client mistake or a service manager refusal: answered with `status` and the message. */
export class SvcError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
export const fail = (status: number, message: string): never => { throw new SvcError(status, message); };

/** A unit name as systemd takes it: a bare name is a `.service`; templates need an instance. Undefined when invalid. */
export function normalizeUnit(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 255 || !UNIT.test(value)) return undefined;
  const name = TYPES.test(value) ? value : `${value}.service`;
  if (name.length > 255 || (name.includes("@") && !TYPES.test(name.slice(name.indexOf("@")))) || /@\.[a-z]+$/.test(name)) return undefined;
  return name;
}
const unitName = (value: unknown) => normalizeUnit(value) ?? fail(400, "Invalid systemd unit");

/** Validated settings (`{"settings": {"svc": {"units": [...]}}}`) with names normalised; throws a clear Error. */
export function svcSettings(value: unknown, normalize = normalizeUnit,
  names = "exact systemd unit names (no globs; templates need an instance)"): { units: string[] } {
  if (value === undefined) return { units: [] };
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error('svc settings must be an object like {"units": ["nginx.service"]}');
  const unknown = Object.keys(value).filter((key) => key !== "units");
  if (unknown.length) throw new Error(`svc settings: unknown key ${unknown.join(", ")} (known: units)`);
  const raw = (value as SvcSettings).units;
  if (raw === undefined) return { units: [] };
  if (!Array.isArray(raw)) throw new Error("svc settings: units must be an array of unit names");
  const units: string[] = [];
  for (const entry of raw) {
    const name = normalize(entry);
    if (name === undefined) throw new Error(`svc settings: units entries must be ${names}, got ${JSON.stringify(entry)}`);
    if (units.includes(name)) throw new Error(`svc settings: units lists ${name} more than once`);
    units.push(name);
  }
  return { units };
}

const string = { type: "string" } as const;
const unit = { ...string, pattern: UNIT.source, maxLength: 255 } as const;
const pattern = { ...string, pattern: PATTERN.source } as const;
const status = { type: "object", properties: { unit: string, load: string, active: string, sub: string, description: string } } as const;
/** The fleet's restart evidence (verification.ts), checked by clients before they call a restart verified. */
const verification = {
  type: "object", properties: {
    ...Object.fromEntries(["operationId", "attemptId", "action", "target", "expected", "observed", "process", "verdict", "reason"]
      .map((key) => [key, { type: "string" }])),
    ready: { type: "boolean" }, startedAt: { type: "number" }, stoppedAt: { type: "number" }, observedAt: { type: "number" },
  },
  required: ["operationId", "attemptId", "action", "target", "expected", "process", "verdict", "reason", "startedAt", "stoppedAt"],
};
const read = { readOnly: true, scope: "read" } as const;
const actions = { readOnly: false, scope: "actions", confirm: true } as const;

/** One printable line of a tool's message, safe for a terminal. */
export const reason = (stderr: string) => stderr.split("\n").map((line) => line.replace(/[\p{Cc}\p{Cf}]/gu, "").trim()).find(Boolean)?.slice(0, 200) ?? "";
const DENIED = /access denied|interactive authentication required|not authorized|permission denied|polkit/i;
const MISSING = /not found|not loaded|no such file or directory|does not exist/i;

/** The `{unit, confirm: true}` body of a change, checked in order: JSON, fields, unit, confirm, then the allowlist. */
export async function changeRequest(request: Request, normalize: (value: unknown) => string | undefined, invalid: string, allowed: Set<string>) {
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") fail(400, "Expected a JSON body");
  const input: unknown = await request.json().catch(() => undefined);
  if (!input || typeof input !== "object" || Array.isArray(input)) return fail(400, "Expected {unit, confirm: true}");
  const body = input as Record<string, unknown>;
  const extra = Object.keys(body).find((key) => key !== "unit" && key !== "confirm");
  if (extra !== undefined) fail(400, `unknown field "${extra}" (expected unit and confirm)`);
  const name = normalize(body.unit) ?? fail(400, invalid);
  if (body.confirm !== true) fail(400, "Confirm the change first (pass --yes, or confirm: true)");
  if (!allowed.has(name)) {
    fail(403, `unit ${name} is not in svc's allowlist; add it to "settings": {"svc": {"units": [...]}} in this host's config and restart hx host`);
  }
  return { name, requested: body.unit as string };
}

export function svcPlugin(deps: SvcDeps, settings?: unknown) {
  const allowed = new Set(svcSettings(settings).units);
  const bounded = (signal: AbortSignal, ms: number) => {
    const deadline = deps.deadline(ms);
    return { deadline, signal: AbortSignal.any([signal, deadline]) };
  };

  /** One systemctl call within `ms`; a deadline becomes 504, anything else the caller maps from the exit. */
  async function systemctl(args: string[], signal: AbortSignal, ms: number, what: string, after = ""): Promise<SvcRun> {
    const call = bounded(signal, ms);
    try { return await deps.run([...SYSTEMCTL, ...args], call.signal); }
    catch (error) {
      if (call.deadline.aborted && !signal.aborted) return fail(504, `${what} timed out after ${ms / 1000} s${after}`);
      throw error;
    }
  }

  async function show(name: string, signal: AbortSignal) {
    const run = await systemctl(["show", PROPERTIES, "--", name], signal, READ_TIMEOUT_MS, `systemctl show ${name}`);
    if (run.code !== 0) return fail(502, `systemctl show ${name} failed (exit ${run.code}): ${reason(run.stderr)}`);
    const fields: Record<string, string> = {};
    for (const line of run.stdout.split("\n")) {
      const eq = line.indexOf("=");
      if (eq > 0) fields[line.slice(0, eq)] = line.slice(eq + 1);
    }
    if (!fields.Id || fields.LoadState === "not-found") return fail(404, `unit ${name} not found`);
    const id = normalizeUnit(fields.Id) ?? fail(502, `systemctl show ${name} returned an unrecognised unit`);
    return { invocation: fields.InvocationID ?? "", status: { unit: id, load: fields.LoadState ?? "", active: fields.ActiveState ?? "",
      sub: fields.SubState ?? "", description: fields.Description ?? "" } satisfies UnitStatus };
  }

  async function list(raw: string | undefined, signal: AbortSignal): Promise<UnitStatus[]> {
    if (raw !== undefined && !PATTERN.test(raw)) fail(400, "Invalid unit pattern");
    const run = await systemctl(["list-units", "--all", "--type=service", "--output=json", "--", ...(raw === undefined ? [] : [raw])],
      signal, READ_TIMEOUT_MS, "systemctl list-units");
    if (run.code !== 0) return fail(502, `systemctl list-units failed (exit ${run.code}): ${reason(run.stderr)}`);
    let rows: unknown;
    try { rows = JSON.parse(run.stdout || "[]"); } catch { rows = undefined; }
    if (!Array.isArray(rows)) return fail(502, "systemctl list-units returned unrecognised output");
    return rows.map((row: Record<string, unknown>) => {
      const text = (key: string) => typeof row?.[key] === "string" ? row[key] as string : "";
      return { unit: text("unit"), load: text("load"), active: text("active"), sub: text("sub"), description: text("description") };
    });
  }

  async function change(action: SvcAction, node: string, request: Request) {
    const { name, requested } = await changeRequest(request, normalizeUnit, "Invalid systemd unit", allowed);
    const before = await show(name, request.signal);
    const run = await systemctl([action, "--", name], request.signal, CHANGE_TIMEOUT_MS, `systemctl ${action} ${name}`,
      "; the job may still be running: check svc status before trying again");
    const startedAt = deps.now();
    if (run.code !== 0) {
      const why = reason(run.stderr);
      if (DENIED.test(why)) {
        fail(403, `systemctl ${action} ${name}: permission denied (${why}); hx host must run as root, or a polkit rule must let its user manage units`);
      }
      if (run.code === 5 || MISSING.test(why)) fail(404, `unit ${name} not found (${why})`);
      if (action !== "restart") fail(502, `systemctl ${action} ${name} failed (exit ${run.code})${why ? `: ${why}` : ""}`);
    }
    // One re-read, never a retry: report what the unit looks like now.
    const after = await show(before.status.unit, request.signal).catch(() => undefined);
    const observedAt = deps.now();
    const state = after ? { status: after.status } : {};
    if (action !== "restart") return { ok: true, unit: before.status.unit, action, ...state };

    const target = `${node}/${before.status.unit}`;
    const expected = !before.invocation && ["inactive", "failed"].includes(before.status.active) ? "absent" : before.invocation;
    const proof = restartEvidence({ operationId: deps.uuid(), attemptId: deps.uuid(), target, expected,
      process: run.code === 0 ? "completed" : "failed", startedAt, stoppedAt: deps.now(),
      sample: after && { target: `${node}/${after.status.unit}`, value: after.invocation, at: observedAt,
        ready: after.status.load === "loaded" && after.status.active === "active" && after.status.sub === "running" } });
    const result = { ok: proof.verdict === "verified", unit: before.status.unit, requestedUnit: requested, action, verification: proof, ...state };
    if (result.ok) return result;
    const failed = run.code === 0 ? "" : `systemctl exited ${run.code}${reason(run.stderr) ? `: ${reason(run.stderr)}` : ""}; `;
    return Response.json({ ...result, error: `restart of ${before.status.unit} not verified: ${failed}${proof.reason}` }, { status: 503 });
  }

  return svcProcedures({
    list,
    status: async (raw, signal) => (await show(unitName(raw), signal)).status,
    change,
  });
}

export interface SvcHandlers {
  list(pattern: string | undefined, signal: AbortSignal): Promise<unknown>;
  status(unit: string | undefined, signal: AbortSignal): Promise<unknown>;
  change(action: SvcAction, node: string, request: Request): Promise<unknown>;
}

// Client mistakes and service manager refusals come back with a status and a message; anything else is the host's 500.
const answer = async <T>(work: () => Promise<T>): Promise<T | Response> => {
  try { return await work(); }
  catch (error) {
    if (error instanceof SvcError) return Response.json({ error: error.message }, { status: error.status });
    throw error;
  }
};

/** svc's procedures over a platform's handlers: one wire shape for every backend. */
export function svcProcedures(handlers: SvcHandlers) {
  return defineModule("svc", [
    { action: "list", method: "GET", path: "/svc", summary: "List services loaded by systemd or launchd", hx: read,
      query: { pattern }, response: { type: "array", items: status },
      handler: ({ url, request }) => answer(() => handlers.list(url.searchParams.get("pattern") ?? undefined, request.signal)) },
    { action: "status", method: "GET", path: "/svc/status", summary: "Get the state of a service (exact launchd label on macOS, systemd unit on Linux)", hx: read,
      query: { unit }, requiredQuery: ["unit"], response: status,
      handler: ({ url, request }) => answer(() => handlers.status(url.searchParams.get("unit") ?? undefined, request.signal)) },
    ...(["start", "stop", "restart"] as const).map((action) => ({
      action, method: "POST" as const, path: `/svc/${action}`, summary: `${action[0]!.toUpperCase()}${action.slice(1)} a service (exact launchd label on macOS, systemd unit on Linux)`, hx: actions,
      body: { type: "object", properties: { unit, confirm: { type: "boolean" } }, required: ["unit"] },
      response: { type: "object", properties: { ok: { type: "boolean" }, unit, action: string, status,
        ...(action === "restart" ? { requestedUnit: unit, verification } : {}) } },
      handler: ({ node, request }: { node: string; request: Request }) => answer(() => handlers.change(action, node, request)),
    })),
  ]);
}

type Sample = { target: string; value: string; ready: boolean; at: number };
/** The fleet's restart verdict (verification.ts planVerification), ported: verified only when a new, ready instance
 * of the same unit is seen within the window after systemctl returned. */
export function restartEvidence(o: { operationId: string; attemptId: string; target: string; expected: string;
  process: "completed" | "failed"; startedAt: number; stoppedAt: number; sample?: Sample }) {
  const { sample, ...rest } = o;
  const base = { action: "restart" as const, ...rest };
  const knownBaseline = o.expected === "absent" || INVOCATION.test(o.expected);
  const why = o.stoppedAt < o.startedAt || o.stoppedAt - o.startedAt > VERIFY_WINDOW_MS ? "deadline exceeded"
    : !sample ? "missing evidence" : sample.target !== o.target ? "wrong target"
    : sample.at < o.startedAt || sample.at > o.stoppedAt ? "stale evidence"
    : !knownBaseline || !INVOCATION.test(sample.value) ? "missing identity" : undefined;
  if (why || !sample) return { ...base, verdict: "uncertain" as const, reason: why ?? "missing evidence" };
  const unchanged = sample.value === o.expected;
  return { ...base, observed: sample.value, observedAt: sample.at, ready: sample.ready,
    verdict: unchanged || !sample.ready ? "failed" as const : "verified" as const,
    reason: unchanged ? "instance unchanged" : sample.ready ? "target ready" : "target unhealthy" };
}

/** Loading this file by path (`{"modules": [".../svc/index.ts"]}`) serves the plugin with no units allowed to change. */
export const procedures = svcPlugin(realSvcDeps());
