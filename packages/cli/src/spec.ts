declare const HX_PUBLIC: boolean | undefined;
// OpenAPI 3.1 (oRPC v2) document -> list of CLI operations.
import type { Flag, OpenApiDoc, Operation, Schema } from "./types.ts";
import { ENGINEERING_COORDINATOR_COMMAND } from "./global-syntax.ts";

const METHODS = ["get", "post", "put", "patch", "delete"];

export function toKebab(s: string): string {
  return s
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .replace(/[._\s]+/g, "-")
    .toLowerCase();
}

/** Resolve local `$ref`s (bounded depth; cyclic refs are left as `{}`). */
export function deref(schema: Schema | undefined, doc: OpenApiDoc, depth = 0): Schema {
  if (!schema || typeof schema !== "object") return {};
  if (typeof schema.$ref === "string") {
    if (depth > 20 || !schema.$ref.startsWith("#/")) return {};
    let cur: any = doc;
    for (const part of schema.$ref.slice(2).split("/")) cur = cur?.[part.replace(/~1/g, "/").replace(/~0/g, "~")];
    return deref(cur, doc, depth + 1);
  }
  const out: Schema = { ...schema };
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    if (Array.isArray(out[key])) out[key] = out[key].map((s: Schema) => deref(s, doc, depth + 1));
  }
  if (out.items) out.items = deref(out.items, doc, depth + 1);
  if (out.properties) {
    out.properties = Object.fromEntries(
      Object.entries(out.properties as Record<string, Schema>).map(([k, v]) => [k, deref(v, doc, depth + 1)]),
    );
  }
  return out;
}

/** Merge `allOf` of plain objects into one object schema (best effort). */
function flattenObject(schema: Schema): Schema {
  if (!Array.isArray(schema.allOf)) return schema;
  const merged: Schema = { ...schema, properties: { ...(schema.properties ?? {}) }, required: [...(schema.required ?? [])] };
  delete merged.allOf;
  for (const part of schema.allOf as Schema[]) {
    const p = flattenObject(part);
    Object.assign(merged.properties, p.properties ?? {});
    merged.required.push(...(p.required ?? []));
    if (p.type && !merged.type) merged.type = p.type;
  }
  return merged;
}

const isUploadOver = (v: unknown): v is NonNullable<Flag["uploadOver"]> => {
  const o = v as NonNullable<Flag["uploadOver"]> | undefined;
  return !!o && Number.isSafeInteger(o.bytes) && o.bytes > 0 && typeof o.action === "string" && /^[\w.-]+$/.test(o.name);
};

export function parseOperations(doc: OpenApiDoc, includeResponse = true): Operation[] {
  const ops: Operation[] = [];
  for (const [path, item] of Object.entries(doc.paths ?? {})) {
    const shared: any[] = Array.isArray(item.parameters) ? item.parameters : [];
    for (const method of METHODS) {
      const raw = item[method];
      if (!raw || typeof raw.operationId !== "string") continue;
      const dot = raw.operationId.indexOf(".");
      if (dot <= 0 || dot === raw.operationId.length - 1) continue;
      const module = raw.operationId.slice(0, dot);
      if (typeof HX_PUBLIC === "undefined" && (module === ENGINEERING_COORDINATOR_COMMAND)) continue;
      const action = toKebab(raw.operationId.slice(dot + 1));
      const x = raw["x-hx"] ?? {};
      const flags: Flag[] = [];

      for (const p of [...shared, ...(raw.parameters ?? [])]) {
        if (p.in !== "path" && p.in !== "query") continue;
        if (typeof HX_PUBLIC === "undefined" && (p.in === "query" && (raw.operationId === "media.intakeStage" && ["sha256", "confirm"].includes(p.name) || raw.operationId === "nextcloud.upload" && p.name === "confirm"))) continue;
        const schema = deref(p.schema, doc);
        flags.push({
          name: toKebab(p.name),
          prop: p.name,
          in: p.in,
          schema,
          required: p.in === "path" ? true : p.required === true,
          description: p.description ?? schema.description ?? "",
          ...(schema["x-hx-stdin"] === true ? { stdin: true as const } : {}),
          ...(schema["x-hx-uuid"] === true ? { uuid: true as const } : {}),
          ...(schema["x-hx-filename"] === true ? { filename: true as const } : {}),
        });
      }

      let rawBody: Operation["rawBody"];
      let hasBody = false;
      const json = raw.requestBody?.content?.["application/json"]?.schema;
      if (json) {
        hasBody = true;
        const schema = flattenObject(deref(json, doc));
        const required = raw.requestBody.required === true;
        if (schema.type === "object" && schema.properties) {
          const req = new Set<string>(schema.required ?? []);
          for (const [prop, ps] of Object.entries(schema.properties as Record<string, Schema>)) {
            flags.push({
              name: toKebab(prop),
              prop,
              in: "body",
              schema: ps,
              required: req.has(prop),
              description: ps.description ?? "",
              ...(ps.writeOnly === true ? { secret: true as const } : {}),
              ...(ps["x-hx-stdin"] === true ? { stdin: true as const } : {}),
              ...(ps["x-hx-uuid"] === true ? { uuid: true as const } : {}),
              ...(isUploadOver(ps["x-hx-upload-over"]) ? { uploadOver: ps["x-hx-upload-over"] } : {}),
            });
          }
        } else {
          rawBody = { required, schema };
        }
      }

      if (typeof HX_PUBLIC === "undefined" && (raw.operationId === "nextcloud.download" || raw.operationId === "nextcloud.upload" || raw.operationId === "media.intakeStage")) {
        const upload = raw.operationId !== "nextcloud.download";
        flags.push({ name: "file", prop: "file", in: "local", required: true,
          schema: { type: "string", minLength: 1, maxLength: 4096 },
          description: upload ? "Path to a local regular file" : "New local destination (will not overwrite)" });
      }
      let upload: Operation["upload"];
      if (x.upload && typeof x.upload === "object") {
        const status = typeof x.upload.status === "string" ? toKebab(x.upload.status) : undefined;
        // The client fills these in; `id` stays a flag, to resume an earlier upload.
        const managed = flags.filter((f) => f.in === "query" && (f.prop === "offset" || f.prop === "size" || f.prop === "sha256" || status !== undefined && f.prop === "id")).map((f) => f.prop);
        for (let i = flags.length - 1; i >= 0; i--) {
          const f = flags[i]!;
          if (!managed.includes(f.prop) || f.in !== "query") continue;
          if (f.prop === "id") flags[i] = { ...f, required: false, description: "Resume the interrupted upload with this id" };
          else flags.splice(i, 1);
        }
        flags.push({ name: "file", prop: "file", in: "local", required: true, schema: { type: "string", minLength: 1 }, description: "Local file to send" });
        upload = { managed, ...(status ? { status } : {}), ...(Number.isSafeInteger(x.upload.maxBytes) ? { maxBytes: x.upload.maxBytes as number } : {}) };
      }
      const download = x.download === true;
      if (download) flags.push({ name: "out", prop: "out", in: "local", required: false, schema: { type: "string", minLength: 1 },
        description: "New file to write (never overwrites); default: the file's own name here" });
      const responses = raw.responses ?? {};
      const stream = Object.values<any>(responses).some((r) => r?.content?.["text/event-stream"]);

      const ok = Object.entries<any>(responses).find(([code]) => /^2\d\d$/.test(code) && code !== "204")?.[1];
      // A stream's schema describes each event.
      const respSchema = ok?.content?.["application/json"]?.schema ?? (stream ? ok?.content?.["text/event-stream"]?.schema : undefined);

      ops.push({
        id: raw.operationId,
        module,
        action,
        method: method.toUpperCase(),
        path,
        summary: raw.summary ?? "",
        description: typeof raw.description === "string" ? raw.description : undefined,
        readOnly: x.readOnly === true,
        scope: typeof x.scope === "string" ? x.scope : "",
        confirm: x.confirm === true,
        stream,
        flags,
        rawBody,
        hasBody,
        response: respSchema && includeResponse ? deref(respSchema, doc) : undefined,
        responseImages: Object.keys(ok?.content ?? {}).filter((type) => /^image\/(jpeg|png|webp|gif)$/.test(type)),
        ...(x.access === "secret" ? { access: "secret" as const } : {}),
        ...(upload ? { upload } : {}),
        ...(download ? { download: true as const } : {}),
      });
    }
  }
  return ops.sort((a, b) => a.module.localeCompare(b.module) || a.action.localeCompare(b.action));
}
