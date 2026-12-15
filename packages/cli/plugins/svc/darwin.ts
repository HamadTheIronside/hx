// Plugin `svc` on macOS: launchd jobs in the host user's own domain (gui/<uid>); the host runs as that user's launch
// agent, so system daemons are out of reach. A unit is an exact launchd label. svc.list and svc.status read any job;
// start, stop and restart change only labels in the allowlist (settings.svc.units), each after confirm: true, with one
// `launchctl kickstart` or `kill` that is never retried, then one re-read. Same procedures as the systemd backend.
import { createHash } from "node:crypto";
import { PATTERN, UNIT } from "../../src/machine-wire.ts";
import { CHANGE_TIMEOUT_MS, READ_TIMEOUT_MS, changeRequest, fail, reason, restartEvidence, svcProcedures, svcSettings,
  type SvcAction, type SvcDeps, type SvcRun, type UnitStatus } from "./index.ts";

export interface SvcDarwinDeps extends SvcDeps {
  /** The host user's id: its launchd domain is gui/<uid>. */
  uid: number;
}

export const LAUNCHCTL = "/bin/launchctl";
/** launchctl's exit when the domain has no such service. */
const NOT_FOUND = 113;
const MISSING = /could not find service|no such process|not found/i;
const DENIED = /not permitted|permission denied|not privileged|insufficient privileges/i;

/** A launchd label as svc takes it: exact, no globs or escapes. Undefined when invalid. */
export function normalizeLabel(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 255 && UNIT.test(value) && !value.includes("\\") ? value : undefined;
}
const labelName = (value: unknown) => normalizeLabel(value) ?? fail(400, "Invalid launchd label");

/** A shell-style glob (`*`, `?`, `[a-z]`, `[!a]`) over PATTERN's alphabet as an anchored RegExp; undefined when invalid. */
export function globRegex(pattern: string): RegExp | undefined {
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    const close = c === "[" ? pattern.indexOf("]", pattern[i + 1] === "!" ? i + 3 : i + 2) : -1;
    if (c === "*") source += ".*";
    else if (c === "?") source += ".";
    else if (close > 0) {
      const body = pattern.slice(i + 1, close);
      source += `[${body.startsWith("!") ? `^${body.slice(1)}` : body}]`;
      i = close;
    } else source += c.replace(/[.\[\]]/, "\\$&");
  }
  try { return new RegExp(`^${source}$`); } catch { return undefined; }
}

/** The top level of `launchctl print <target>`: `key = value` lines, and the `arguments` block as a list. */
export function parsePrint(text: string): { fields: Record<string, string>; args: string[] } {
  const fields: Record<string, string> = {};
  const args: string[] = [];
  let depth = 0, inArgs = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line === "}") { if (--depth <= 1) inArgs = false; continue; }
    const open = line.endsWith("{");
    if (depth === 1) {
      const eq = line.indexOf(" = ");
      if (eq > 0 && open) inArgs = line.slice(0, eq) === "arguments";
      else if (eq > 0) fields[line.slice(0, eq)] ??= line.slice(eq + 3);
    } else if (depth === 2 && inArgs && !open) args.push(line);
    if (open) depth++;
  }
  return { fields, args };
}

/** A leading integer (`78: EX_CONFIG` is 78), or null (`(never exited)`). */
const integer = (value: string | undefined) => {
  const m = value === undefined ? null : /^-?\d+/.exec(value);
  return m ? Number(m[0]) : null;
};
const printable = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 512);

/** One launchd job as launchctl print shows it. */
export interface LaunchdJob {
  state: string;
  running: boolean;
  pid: number | null;
  runs: number;
  lastExit: number | null;
  signal: string;
  path: string;
  program: string;
  type: string;
}

export function launchdJob(text: string): LaunchdJob {
  const { fields, args } = parsePrint(text);
  const state = fields.state ?? "";
  const pid = integer(fields.pid);
  return { state, running: state === "running", pid: pid && pid > 0 ? pid : null, runs: integer(fields.runs) ?? 0,
    lastExit: integer(fields["last exit code"]), signal: fields["last terminating signal"] ?? "", path: fields.path ?? "",
    program: fields.program ?? args[0] ?? "", type: fields.type ?? "" };
}

/** systemd's ActiveState for a launchd job: running is active, a nonzero last exit is failed. */
export const activeState = (job: { state: string; lastExit: number | null }) =>
  job.state === "running" ? "active" : job.state === "spawn scheduled" ? "activating"
    : job.lastExit !== null && job.lastExit !== 0 ? "failed" : "inactive";

/** svc's status fields for one printed job; sub is launchd's own state. */
export function printedStatus(label: string, job: LaunchdJob): UnitStatus {
  const facts = [job.pid ? `pid ${job.pid}` : "", `runs ${job.runs}`, job.lastExit === null ? "" : `last exit ${job.lastExit}`,
    job.signal ? `last signal ${job.signal}` : ""].filter(Boolean).join(", ");
  return { unit: label, load: "loaded", active: activeState(job), sub: printable(job.state),
    description: printable(`${job.program || job.path}${job.program || job.path ? " " : ""}(${facts})`) };
}

/** `launchctl list` (`PID\tStatus\tLabel` rows; `-` for none) as svc rows, sorted by label. */
export function parseList(text: string): UnitStatus[] {
  return text.split("\n").flatMap((line) => {
    const cols = line.split("\t");
    if (cols.length !== 3 || cols[0] === "PID") return [];
    const pid = /^\d+$/.test(cols[0]!) ? Number(cols[0]) : null;
    const exit = /^-?\d+$/.test(cols[1]!) ? Number(cols[1]) : null;
    const state = pid ? "running" : "not running";
    return [{ unit: printable(cols[2]!.trim()), load: "loaded", active: activeState({ state, lastExit: exit }), sub: state,
      description: pid ? `pid ${pid}` : exit === null ? "" : `last exit ${exit}` }];
  }).filter((row) => row.unit).sort((a, b) => a.unit.localeCompare(b.unit));
}

/** A 32-hex identity of one launchd instance (label, spawn count, pid), so restart evidence matches systemd's
 * InvocationID shape. Empty when nothing runs. */
export const instanceId = (label: string, job: LaunchdJob) =>
  job.pid ? createHash("sha256").update(`${label}\0${job.runs}\0${job.pid}`).digest("hex").slice(0, 32) : "";

export function svcDarwinPlugin(deps: SvcDarwinDeps, settings?: unknown) {
  const allowed = new Set(svcSettings(settings, normalizeLabel, "exact launchd labels (no globs)").units);
  if (!Number.isSafeInteger(deps.uid) || deps.uid < 0) throw new Error(`svc: invalid user id ${deps.uid}`);
  const domain = `gui/${deps.uid}`;

  async function launchctl(args: string[], signal: AbortSignal, ms: number, what: string, after = ""): Promise<SvcRun> {
    const deadline = deps.deadline(ms);
    try { return await deps.run([LAUNCHCTL, ...args], AbortSignal.any([signal, deadline])); }
    catch (error) {
      if (deadline.aborted && !signal.aborted) return fail(504, `${what} timed out after ${ms / 1000} s${after}`);
      throw error;
    }
  }

  async function show(label: string, signal: AbortSignal) {
    const run = await launchctl(["print", `${domain}/${label}`], signal, READ_TIMEOUT_MS, `launchctl print ${label}`);
    if (run.code === NOT_FOUND || (run.code !== 0 && MISSING.test(run.stderr + run.stdout))) return fail(404, `unit ${label} not found in ${domain}`);
    if (run.code !== 0) return fail(502, `launchctl print ${label} failed (exit ${run.code}): ${reason(run.stderr || run.stdout)}`);
    const job = launchdJob(run.stdout);
    return { job, invocation: instanceId(label, job), status: printedStatus(label, job) };
  }

  async function list(raw: string | undefined, signal: AbortSignal): Promise<UnitStatus[]> {
    if (raw !== undefined && !PATTERN.test(raw)) fail(400, "Invalid unit pattern");
    const run = await launchctl(["list"], signal, READ_TIMEOUT_MS, "launchctl list");
    if (run.code !== 0) return fail(502, `launchctl list failed (exit ${run.code}): ${reason(run.stderr)}`);
    const match = raw === undefined ? undefined : globRegex(raw) ?? fail(400, "Invalid unit pattern");
    return parseList(run.stdout).filter((row) => !match || match.test(row.unit));
  }

  async function change(action: SvcAction, node: string, request: Request) {
    const { name, requested } = await changeRequest(request, normalizeLabel, "Invalid launchd label", allowed);
    const before = await show(name, request.signal);
    if (action === "stop" && !before.job.running) {
      return { ok: true, unit: name, action, status: before.status, detail: `${name} was not running; nothing to stop` };
    }
    const target = `${domain}/${name}`;
    const argv = action === "start" ? ["kickstart", target] : action === "restart" ? ["kickstart", "-k", target] : ["kill", "SIGTERM", target];
    const what = `launchctl ${argv.slice(0, -1).join(" ")} ${name}`;
    const run = await launchctl(argv, request.signal, CHANGE_TIMEOUT_MS, what, "; check svc status before trying again");
    const startedAt = deps.now();
    if (run.code !== 0) {
      const why = reason(run.stderr || run.stdout);
      if (DENIED.test(why)) fail(403, `${what}: permission denied (${why}); hx host runs as your launch agent and manages only jobs in ${domain}`);
      if (run.code === NOT_FOUND || MISSING.test(why)) fail(404, `unit ${name} not found in ${domain} (${why})`);
      if (action !== "restart") fail(502, `${what} failed (exit ${run.code})${why ? `: ${why}` : ""}`);
    }
    // One re-read, never a retry: report what the job looks like now.
    const after = await show(name, request.signal).catch(() => undefined);
    const observedAt = deps.now();
    const state = after ? { status: after.status } : {};
    if (action === "start") {
      const ran = !after || after.job.running || after.job.runs > before.job.runs;
      return { ok: true, unit: name, action, ...state, ...(ran ? {} : { detail: `no new run of ${name} read back; check svc status` }) };
    }
    if (action === "stop") {
      const detail = !after?.job.running ? undefined : after.job.pid !== before.job.pid
        ? `${name} is running again (pid ${after.job.pid}): launchd restarts KeepAlive jobs; launchctl bootout ${target} keeps it stopped`
        : `${name} is still running (pid ${after.job.pid}) after SIGTERM; launchd sends SIGKILL after the job's exit timeout; check svc status`;
      return { ok: true, unit: name, action, ...state, ...(detail ? { detail } : {}) };
    }

    const proofTarget = `${node}/${name}`;
    const expected = !before.invocation && ["inactive", "failed"].includes(before.status.active) ? "absent" : before.invocation;
    const proof = restartEvidence({ operationId: deps.uuid(), attemptId: deps.uuid(), target: proofTarget, expected,
      process: run.code === 0 ? "completed" : "failed", startedAt, stoppedAt: deps.now(),
      sample: after && { target: proofTarget, value: after.invocation, at: observedAt,
        ready: after.status.load === "loaded" && after.status.active === "active" && after.status.sub === "running" } });
    const result = { ok: proof.verdict === "verified", unit: name, requestedUnit: requested, action, verification: proof, ...state };
    if (result.ok) return result;
    const failed = run.code === 0 ? "" : `launchctl exited ${run.code}${reason(run.stderr) ? `: ${reason(run.stderr)}` : ""}; `;
    return Response.json({ ...result, error: `restart of ${name} not verified: ${failed}${proof.reason}` }, { status: 503 });
  }

  return svcProcedures({
    list,
    status: async (raw, signal) => (await show(labelName(raw), signal)).status,
    change,
  });
}
