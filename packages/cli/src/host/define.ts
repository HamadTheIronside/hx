import type { Procedure } from "@hx-exec/sdk";
import type { OpenApiDoc } from "../types.ts";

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
    ids.add(id);
    routes.add(route);
  }
  return procedures;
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
          ...(p.hx.access ? { access: p.hx.access } : {}) },
        ...(p.query ? { parameters: Object.entries(p.query).map(([name, schema]) => ({ name, in: "query", required: p.requiredQuery?.includes(name) ?? false, schema })) } : {}),
        ...(p.body ? { requestBody: { required: true, content: { "application/json": { schema: p.body } } } } : {}),
        responses: { "200": { description: "ok", content: { [p.stream ? "text/event-stream" : "application/json"]: { schema: p.response },
          ...(p.responseImage ? { [p.responseImage]: { schema: { type: "string", format: "binary" } } } : {}),
        } } },
      },
    };
  }
  return { openapi: "3.1.0", info: { title: `hx host ${node}`, version: "1" }, paths };
}

/** Changes when the set of procedures or their schemas change; the cli refetches the document then. No `-` (cache file names). */
export function contractHash(doc: OpenApiDoc): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(doc)).digest("hex").slice(0, 16);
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
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(withPlugins(doc, new Set([module])).paths)).digest("hex").slice(0, 16);
}
