// Plugin `audit`: read this host's audit log (the JSON lines the host appends to for secret-access calls and the
// refusals on their routes). Read-only and owner-only: rows name secret targets and callers, so the host checks the
// caller with a fresh whois like a secrets call, whatever `allowedLogins` admits elsewhere.
import { defineModule, fail } from "@hx-exec/sdk";
import { realAuditDeps } from "./io.ts";

export interface AuditDeps {
  now: () => number;
  /** The newest part of the log; `truncated` when older lines were left unread; undefined when there is no log yet. */
  read: () => Promise<{ text: string; truncated: boolean } | undefined>;
}

export interface AuditEntry {
  time: number;
  actor: string | null;
  ip: string | null;
  procedure: string;
  target: string;
  outcome: string;
  error: string | null;
  commit: string | null;
}

export interface AuditView {
  rows: AuditEntry[];
  /** Older matching rows exist: a higher --limit, or the file is larger than what was read. */
  more: boolean;
  /** Lines that are not audit rows (a torn or edited line). */
  unreadable: number;
}

export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 500;
const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** `24h`, `7d`, ... before `now`, or an ISO 8601 time, as epoch ms. */
export function sinceTime(value: string, now: number): number {
  const relative = /^([1-9]\d{0,5})([smhdw])$/.exec(value);
  if (relative) return now - Number(relative[1]) * UNITS[relative[2]!]!;
  const at = /^\d{4}-\d{2}-\d{2}/.test(value) ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(at)) fail(400, "since: use a duration such as 24h or an ISO 8601 time");
  return at;
}

const text = (value: unknown) => typeof value === "string" ? value : null;

function entry(line: string): AuditEntry | undefined {
  let row: unknown;
  try { row = JSON.parse(line); } catch { return undefined; }
  if (!row || typeof row !== "object" || Array.isArray(row)) return undefined;
  const r = row as Record<string, unknown>;
  const time = typeof r.at === "string" ? Date.parse(r.at) : Number.NaN;
  if (!Number.isFinite(time) || typeof r.procedure !== "string" || typeof r.outcome !== "string") return undefined;
  return { time, actor: text(r.caller), ip: text(r.peer), procedure: r.procedure, target: text(r.target) ?? "",
    outcome: r.outcome, error: text(r.reason), commit: text(r.commit) };
}

export interface AuditFilter { since?: number; actor?: string; procedure?: string; outcome?: string; limit: number }

/** Newest first. */
export async function auditList(deps: AuditDeps, filter: AuditFilter): Promise<AuditView> {
  const log = await deps.read();
  const rows: AuditEntry[] = [];
  let unreadable = 0;
  let more = false;
  const lines = log?.text.split("\n") ?? [];
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]) continue;
    const row = entry(lines[i]!);
    if (!row) { unreadable++; continue; }
    if (filter.since !== undefined && row.time < filter.since) continue;
    if (filter.actor !== undefined && row.actor !== filter.actor) continue;
    if (filter.procedure !== undefined && row.procedure !== filter.procedure) continue;
    if (filter.outcome !== undefined && row.outcome !== filter.outcome) continue;
    if (rows.length === filter.limit) { more = true; break; }
    rows.push(row);
  }
  // Rows older than the part that was read may match too, unless the oldest line read is already before `since`.
  if (log?.truncated && !more) {
    const oldest = lines.map(line => line && entry(line)).find(Boolean) as AuditEntry | undefined;
    more = filter.since === undefined || !oldest || oldest.time >= filter.since;
  }
  return { rows, more, unreadable };
}

const nullable = { type: ["string", "null"] } as const;
export const auditResponse = {
  type: "object",
  required: ["rows", "more", "unreadable"],
  properties: {
    rows: {
      type: "array",
      items: {
        type: "object",
        required: ["time", "actor", "ip", "procedure", "target", "outcome", "error", "commit"],
        properties: { time: { type: "number", "x-hx-format": "epoch-ms" }, actor: nullable, ip: nullable, procedure: { type: "string" },
          target: { type: "string" }, outcome: { type: "string" }, error: nullable, commit: nullable },
      },
    },
    more: { type: "boolean" },
    unreadable: { type: "integer" },
  },
} as const;

const outcomes = ["served", "attempted", "published", "failed", "refused"];
const FILTERS = ["since", "actor", "procedure", "outcome", "limit"] as const;
const word = { type: "string", minLength: 1, maxLength: 255 } as const;

export const auditPlugin = (deps: AuditDeps) => defineModule("audit", [
  {
    action: "list",
    summary: "This host's audit log (secret calls and refusals), newest first",
    method: "GET",
    path: "/audit",
    hx: { readOnly: true, scope: "read", access: "secret" },
    query: {
      since: { ...word, description: "Only rows from this long ago (30m, 24h, 7d) or from an ISO 8601 time" },
      actor: { ...word, description: "Only this caller login" },
      procedure: { ...word, description: "Only this procedure, such as secrets.set" },
      outcome: { ...word, enum: outcomes, description: "Only this outcome: served, attempted, published, failed or refused" },
      limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT, description: `Most rows to return (default ${DEFAULT_LIMIT})` },
    },
    response: auditResponse,
    handler: async ({ url }): Promise<AuditView> => {
      const given = new Map<string, string>();
      for (const [key, value] of url.searchParams) {
        if (!(FILTERS as readonly string[]).includes(key) || given.has(key) || !value || value.length > 255) fail(400, `Invalid filter ${key}`);
        if (key === "outcome" && !outcomes.includes(value)) fail(400, "Invalid audit outcome");
        given.set(key, value);
      }
      const limit = Number(given.get("limit") ?? DEFAULT_LIMIT);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) fail(400, `limit: a whole number from 1 to ${MAX_LIMIT}`);
      const since = given.get("since");
      return auditList(deps, { limit, ...(since === undefined ? {} : { since: sinceTime(since, deps.now()) }),
        actor: given.get("actor"), procedure: given.get("procedure"), outcome: given.get("outcome") });
    },
  },
]);

/** Loading this file by path (`{"modules": [".../audit/index.ts"]}`) serves the plugin on the real machine. */
export const procedures = auditPlugin(realAuditDeps());
