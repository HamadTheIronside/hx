// What a host does between routing a request and calling the handler. The host and `testHost` both run this,
// so a plugin's tests see the same refusals its callers do.
import type { Procedure, ProcedureContext, Schema } from "./index.ts";
import { isProcedureError, ProcedureError } from "./errors.ts";
import { typesOf, validate } from "./schema.ts";

/** A query string value as the type its schema asks for; left as text when it does not parse, so validation names it. */
function fromText(raw: string, schema: Schema): unknown {
  const types = typesOf(schema);
  if (types.includes("string")) return raw;
  if (types.includes("boolean") && (raw === "true" || raw === "false")) return raw === "true";
  if ((types.includes("integer") || types.includes("number")) && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(raw)) return Number(raw);
  if (types.includes("object")) {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  return raw;
}

/** The first thing wrong with the query. Parameters the procedure does not declare are left alone. */
function queryProblem(procedure: Procedure, url: URL): string | undefined {
  for (const [name, schema] of Object.entries(procedure.query ?? {})) {
    const raw = url.searchParams.getAll(name);
    if (!raw.length) {
      if (procedure.requiredQuery?.includes(name)) return `Missing ${name}`;
      continue;
    }
    const list = typesOf(schema).includes("array");
    if (!list && raw.length > 1) return `Repeated ${name}`;
    const value = list ? raw.map(item => fromText(item, (schema.items ?? {}) as Schema)) : fromText(raw[0]!, schema);
    const [problem] = validate(value, schema, name);
    if (problem) return `Invalid ${problem}`;
  }
}

const BAD_BODY = "Expected a JSON body";

/** Read and check a declared body; the returned request holds the same bytes for the handler to read again. */
async function checkBody(procedure: Procedure, request: Request): Promise<{ request: Request; problem?: string }> {
  if (!procedure.body || procedure.method !== "POST") return { request };
  // The confirmation gate stays the handler's: it answers a missing `confirm` in its own words and status.
  const names = ((procedure.body.required ?? []) as string[]).filter(name => !(procedure.hx.confirm && name === "confirm"));
  const schema: Schema = { ...procedure.body, required: names };
  const required = names.length > 0;
  if (!request.body) return { request, ...(required ? { problem: BAD_BODY } : {}) };
  let bytes: ArrayBuffer;
  try { bytes = await request.arrayBuffer(); }
  catch { return { request, problem: "Could not read the request body" }; }
  const copy = new Request(request, { body: bytes });
  if (!bytes.byteLength) return { request: copy, ...(required ? { problem: BAD_BODY } : {}) };
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") return { request: copy, problem: BAD_BODY };
  let value: unknown;
  try { value = JSON.parse(new TextDecoder().decode(bytes)); }
  catch { return { request: copy, problem: BAD_BODY }; }
  const [problem] = validate(value, schema, "body");
  return { request: copy, ...(problem ? { problem: `Invalid ${problem}` } : {}) };
}

/**
 * Check a request against the procedure's `query`, `requiredQuery` and `body`. Returns the context to call the
 * handler with, or throws a 400 {@link ProcedureError}. A refused `access: "secret"` call is audited. No message
 * repeats a value from the request.
 */
export async function checkRequest(procedure: Procedure, ctx: ProcedureContext): Promise<ProcedureContext> {
  let problem = queryProblem(procedure, ctx.url);
  let request = ctx.request;
  if (!problem) ({ request, problem } = await checkBody(procedure, request));
  if (!problem) return { ...ctx, request };
  if (procedure.hx.access === "secret") {
    await ctx.audit?.({ procedure: `${procedure.module}.${procedure.action}`, ...(ctx.caller ? { caller: ctx.caller } : {}),
      peer: ctx.peer, outcome: "refused", reason: problem }).catch(() => {});
  }
  throw new ProcedureError(400, problem);
}

/** A {@link ProcedureError} as the host answers it; undefined for any other error. */
export function errorResponse(error: unknown): Response | undefined {
  if (!isProcedureError(error)) return undefined;
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
  return Response.json({ error: error.message, ...(typeof error.hint === "string" && error.hint ? { hint: error.hint } : {}) }, { status });
}
