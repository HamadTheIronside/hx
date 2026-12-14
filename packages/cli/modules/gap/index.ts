// Module `gap`: feature gaps the owner notes on this host ("hx should do X"), kept in a local file.
// Opt-in and mutating: add and close change the store. No GitHub, no operator, nothing leaves the host.
import { defineModule } from "@hx-exec/sdk";
import { realGapDeps } from "./io.ts";
import { LIMITS, type Gap, type GapFile, type GapList, type GapStatus } from "./wire.ts";

export interface GapDeps {
  /** Shown in errors so the owner can find the store. */
  file: string;
  now: () => number;
  id: () => string;
  /** The store's text, or undefined when there is none yet. */
  read: () => Promise<string | undefined>;
  /** Replace the store atomically. */
  write: (text: string) => Promise<void>;
}

class GapError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const fail = (status: number, message: string): never => { throw new GapError(status, message); };

// A single line of printable text: no control characters, so it is safe to print on the owner's terminal.
const LINE = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u;
const TEXT = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*(?:\n[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*)*$/u;

function field(body: Record<string, unknown>, name: string, max: number, multiline = false): string | undefined {
  const raw = body[name];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") return fail(400, `${name}: expected a string`);
  const value = raw.trim();
  if (!value) return fail(400, `${name}: must not be empty`);
  if (value.length > max) return fail(400, `${name}: at most ${max} characters`);
  if (!(multiline ? TEXT : LINE).test(value)) return fail(400, `${name}: ${multiline ? "no control characters except newlines" : "one line of printable text"}`);
  return value;
}

async function jsonBody(request: Request, allowed: readonly string[]): Promise<Record<string, unknown>> {
  let body: unknown;
  try { body = await request.json(); }
  catch { return fail(400, "expected a JSON body"); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "expected a JSON object");
  const extra = Object.keys(body).find(key => !allowed.includes(key));
  if (extra !== undefined) fail(400, `unknown field "${extra}"`);
  return body as Record<string, unknown>;
}

const isGap = (g: unknown): g is Gap => {
  const v = g as Gap;
  return !!v && typeof v === "object" && typeof v.id === "string" && typeof v.title === "string" &&
    (v.status === "open" || v.status === "closed") && Number.isFinite(v.createdAt);
};

const text = { type: "string" } as const;
const time = { type: "number", "x-hx-format": "epoch-ms" } as const;
const gapSchema = {
  type: "object",
  required: ["id", "title", "status", "createdAt"],
  properties: { id: text, title: text, status: { type: "string", enum: ["open", "closed"] }, createdAt: time,
    command: text, detail: text, closedAt: time, resolution: text },
} as const;
const listSchema = { type: "object", required: ["gaps"], properties: { gaps: { type: "array", items: gapSchema } } } as const;
const idField = { type: "string", description: "Gap UUID or a unique prefix of at least 4 characters" } as const;

export function gapModule(deps: GapDeps) {
  // One host process owns the file: serialize every read-modify-write so concurrent adds never drop one.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => {});
    return next;
  };

  async function load(): Promise<Gap[]> {
    const source = await deps.read();
    if (source === undefined) return [];
    let doc: GapFile;
    try { doc = JSON.parse(source); }
    catch { return fail(500, `gap store ${deps.file} is not valid JSON; fix or move it aside`); }
    if (doc?.version !== 1 || !Array.isArray(doc.gaps) || !doc.gaps.every(isGap)) {
      return fail(500, `gap store ${deps.file} has an unknown format; fix or move it aside`);
    }
    return doc.gaps;
  }
  const save = (gaps: Gap[]) => deps.write(JSON.stringify({ version: 1, gaps } satisfies GapFile, null, 2) + "\n");

  function find(gaps: Gap[], raw: unknown): Gap {
    if (typeof raw !== "string" || !raw.trim()) return fail(400, "id: expected a gap UUID or prefix");
    const id = raw.trim().toLowerCase();
    const exact = gaps.find(g => g.id === id);
    if (exact) return exact;
    if (id.length < LIMITS.prefix) return fail(400, `id: use at least ${LIMITS.prefix} characters`);
    const matches = gaps.filter(g => g.id.startsWith(id));
    if (matches.length > 1) return fail(409, `id "${id}" matches ${matches.length} gaps; use more characters`);
    return matches[0] ?? fail(404, `no gap "${id}"`);
  }

  // Client mistakes come back as 4xx with a message; anything else is the host's 500.
  const answer = async <T>(work: () => Promise<T>): Promise<T | Response> => {
    try { return await work(); }
    catch (error) {
      if (error instanceof GapError) return Response.json({ error: error.message }, { status: error.status });
      throw error;
    }
  };

  return defineModule("gap", [
    {
      action: "add",
      summary: "Note a missing hx feature on this host",
      method: "POST",
      path: "/gap/add",
      hx: { readOnly: false, scope: "actions" },
      body: { type: "object", required: ["title"], properties: {
        title: { type: "string", description: "What hx should do, in one line" },
        detail: { type: "string", description: "Why, context, what you tried" },
        command: { type: "string", description: "The hx command that was missing or fell short" },
      } },
      response: gapSchema,
      handler: ({ request }) => answer(async (): Promise<Gap> => {
        const body = await jsonBody(request, ["title", "detail", "command"]);
        const title = field(body, "title", LIMITS.title) ?? fail(400, "title: required");
        const detail = field(body, "detail", LIMITS.detail, true);
        const command = field(body, "command", LIMITS.command);
        return serial(async () => {
          const gaps = await load();
          if (gaps.length >= LIMITS.gaps) fail(409, `the gap store holds ${LIMITS.gaps} gaps; close or remove some first`);
          const gap: Gap = { id: deps.id().toLowerCase(), title, ...(detail ? { detail } : {}), ...(command ? { command } : {}),
            status: "open", createdAt: deps.now() };
          await save([...gaps, gap]);
          return gap;
        });
      }),
    },
    {
      action: "list",
      summary: "List the feature gaps noted on this host",
      method: "GET",
      path: "/gap",
      hx: { readOnly: true, scope: "read" },
      query: { status: { type: "string", enum: ["open", "closed", "all"], description: "Which gaps to list (default: open)" } },
      response: listSchema,
      handler: ({ url }) => answer(async (): Promise<GapList> => {
        const status = url.searchParams.get("status") ?? "open";
        if (status !== "open" && status !== "closed" && status !== "all") fail(400, "status: expected open, closed or all");
        const gaps = await serial(load);
        return { gaps: gaps.filter(g => status === "all" || g.status === status as GapStatus).sort((a, b) => b.createdAt - a.createdAt) };
      }),
    },
    {
      action: "show",
      summary: "Show one feature gap by UUID or unique prefix",
      method: "GET",
      path: "/gap/show",
      hx: { readOnly: true, scope: "read" },
      query: { id: idField },
      requiredQuery: ["id"],
      response: gapSchema,
      handler: ({ url }) => answer(async (): Promise<Gap> => find(await serial(load), url.searchParams.get("id"))),
    },
    {
      action: "close",
      summary: "Close a feature gap, optionally saying how it was resolved",
      method: "POST",
      path: "/gap/close",
      hx: { readOnly: false, scope: "actions" },
      body: { type: "object", required: ["id"], properties: {
        id: idField,
        resolution: { type: "string", description: "How it was resolved (a version, a command, won't do)" },
      } },
      response: gapSchema,
      handler: ({ request }) => answer(async (): Promise<Gap> => {
        const body = await jsonBody(request, ["id", "resolution"]);
        const resolution = field(body, "resolution", LIMITS.resolution);
        return serial(async () => {
          const gaps = await load();
          const gap = find(gaps, body.id);
          if (gap.status === "closed") fail(409, `gap ${gap.id} is already closed`);
          const closed: Gap = { ...gap, status: "closed", closedAt: deps.now(), ...(resolution ? { resolution } : {}) };
          await save(gaps.map(g => g.id === gap.id ? closed : g));
          return closed;
        });
      }),
    },
  ]);
}

/** Loading this file by path (`{"modules": [".../gap/index.ts"]}`) serves the module with the default store. */
export const procedures = gapModule(realGapDeps());
