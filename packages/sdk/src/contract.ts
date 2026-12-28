// The rules a host applies to procedures, and the document it serves for them.
import { createHash } from "node:crypto";
import type { Procedure } from "./index.ts";

/** The largest request body a host accepts unless a procedure or route sets its own `maxBodyBytes`. */
export const MAX_BODY_BYTES = 32 * 1024;

export interface OpenApiDoc {
  openapi: string;
  info?: Record<string, unknown>;
  paths: Record<string, Record<string, any>>;
  components?: Record<string, any>;
}

type HostProcedure = Procedure & { transportOnly?: boolean };

/** The host's own documents. No procedure may serve below it. */
export const WELL_KNOWN = "/.well-known/hx";

/** The registry: refuses a repeated operationId or route, and anything the cli could not route. */
export function checkProcedures(procedures: HostProcedure[]): HostProcedure[] {
  const ids = new Set<string>();
  const routes = new Set<string>();
  for (const p of procedures) {
    const id = `${p.module}.${p.action}`;
    const route = `${p.method} ${p.path}`;
    if (!/^[a-z][a-z0-9]*$/.test(p.module) || !/^[a-z][A-Za-z0-9]*$/.test(p.action)) throw new Error(`bad operation id ${id}`);
    if (!p.summary) throw new Error(`${id}: summary is required`);
    if (!p.path.startsWith("/")) throw new Error(`${id}: path must start with /`);
    if (p.hx.access !== undefined && p.hx.access !== "secret") throw new Error(`${id}: hx.access must be "secret" when set`);
    if (p.path === WELL_KNOWN || p.path.startsWith(`${WELL_KNOWN}/`)) throw new Error(`${id}: ${WELL_KNOWN} is reserved for the host`);
    if (ids.has(id)) throw new Error(`repeated operationId ${id}`);
    if (routes.has(route)) throw new Error(`repeated route ${route}`);
    checkTransfer(id, p, procedures);
    ids.add(id);
    routes.add(route);
  }
  return procedures;
}

function checkTransfer(id: string, p: HostProcedure, all: HostProcedure[]) {
  if (!p.upload && !p.download) return;
  const fail = (why: string) => { throw new Error(`${id}: ${why}`); };
  if (p.upload && p.download) fail("cannot be both upload and download");
  if (p.stream) fail("a file transfer cannot stream events");
  if (p.hx.confirm || p.hx.confirmToken) fail("a file transfer cannot require confirm; the client already confirms writes");
  if (p.download) {
    if (p.method !== "GET") fail("download needs method GET");
    if (p.query?.out) fail("the query parameter out is the client's --out");
    return;
  }
  if (p.method !== "POST" || p.hx.readOnly) fail("upload needs method POST and hx.readOnly false");
  if (p.body) fail("upload sends the file as its body, so it declares no body");
  if (p.query?.file) fail("the query parameter file is the client's --file");
  const status = p.upload!.status;
  if (status === undefined) return;
  for (const name of ["id", "offset", "size"]) if (!p.query?.[name]) fail(`a resumable upload declares the ${name} query parameter`);
  const reader = all.find(other => other.module === p.module && other.action === status);
  if (!reader || reader.method !== "GET" || !reader.hx.readOnly || !reader.query?.id) fail(`upload.status must name a read-only GET action of ${p.module} that takes id`);
}

export function openApiDocument(procedures: HostProcedure[], node: string): OpenApiDoc {
  const paths: OpenApiDoc["paths"] = {};
  for (const p of procedures) {
    if (p.transportOnly) continue;
    paths[p.path] = {
      ...paths[p.path],
      [p.method.toLowerCase()]: {
        operationId: `${p.module}.${p.action}`,
        summary: p.summary,
        tags: [p.module],
        "x-hx": { readOnly: p.hx.readOnly, scope: p.hx.scope, ...(p.hx.confirm ? { confirm: true } : {}), ...(p.hx.confirmToken ? { confirmToken: p.hx.confirmToken } : {}),
          ...(p.hx.access ? { access: p.hx.access } : {}),
          ...(p.upload ? { upload: { ...(p.upload.status ? { status: p.upload.status } : {}),
            ...(p.maxBodyBytes === "none" ? {} : { maxBytes: p.maxBodyBytes ?? MAX_BODY_BYTES }) } } : {}),
          ...(p.download ? { download: true } : {}) },
        ...(p.query ? { parameters: Object.entries(p.query).map(([name, schema]) => ({ name, in: "query", required: p.requiredQuery?.includes(name) ?? false, schema })) } : {}),
        ...(p.body ? { requestBody: { required: true, content: { "application/json": { schema: p.body } } } } : {}),
        ...(p.upload ? { requestBody: { required: true, content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } } } : {}),
        responses: { "200": { description: "ok", content: p.download ? { "application/octet-stream": { schema: { type: "string", format: "binary" } } } : {
          [p.stream ? "text/event-stream" : "application/json"]: { schema: p.response },
          ...(p.responseImage ? { [p.responseImage]: { schema: { type: "string", format: "binary" } } } : {}),
        } } },
      },
    };
  }
  return { openapi: "3.1.0", info: { title: `hx host ${node}`, version: "1" }, paths };
}

/** The document restricted to the named plugins, keeping order (the hash depends on it). */
export function withPlugins(doc: OpenApiDoc, modules: ReadonlySet<string>): OpenApiDoc {
  const paths = Object.entries(doc.paths ?? {}).flatMap(([path, item]) => {
    const kept = Object.entries(item).filter(([, op]) => modules.has(String((op as { operationId?: unknown }).operationId).split(".")[0]!));
    return kept.length ? [[path, Object.fromEntries(kept)]] : [];
  });
  return { ...doc, paths: Object.fromEntries(paths) };
}

/** One plugin's share of a host document, independent of the node name and of the other plugins. */
export function pluginHash(doc: OpenApiDoc, module: string): string {
  return createHash("sha256").update(JSON.stringify(withPlugins(doc, new Set([module])).paths)).digest("hex").slice(0, 16);
}
