// String -> typed value coercion for CLI flags, over the SDK's JSON Schema validator.
import { describeSchema, typesOf, validate as check } from "@hx-exec/sdk";
import type { Schema } from "./types.ts";

export { describeSchema };

const show = (v: unknown) => (typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v) ?? String(v));

/** Messages show the value, and unknown keys are the host's to refuse. */
export const validate = (v: unknown, s: Schema, path: string): string[] => check(v, s, path, { got: show, open: true });

export type Coerced = { ok: true; value: unknown } | { ok: false; error: string };

/** Turn one raw CLI token into the value the schema asks for. */
export function coerce(raw: string, s: Schema): Coerced {
  const alts: Schema[] | undefined = s.anyOf ?? s.oneOf;
  if (alts) {
    let first: Coerced | undefined;
    if (raw === "null" && alts.some((a) => typesOf(a).includes("null"))) return { ok: true, value: null };
    for (const a of alts) {
      if (typesOf(a).includes("null") && raw !== "null") continue;
      const c = coerce(raw, a);
      if (c.ok && validate(c.value, a, "").length === 0) return c;
      first ??= c;
    }
    return first ?? { ok: false, error: `expected ${describeSchema(s)}` };
  }
  if (Array.isArray(s.enum) && !typesOf(s).length) {
    const hit = s.enum.find((e: unknown) => String(e) === raw);
    return hit === undefined && !s.enum.includes(undefined) ? { ok: true, value: raw } : { ok: true, value: hit };
  }
  const types = typesOf(s);
  const t = types.find((x) => x !== "null") ?? "string";
  if (raw === "null" && types.includes("null")) return { ok: true, value: null };
  switch (t) {
    case "string": return { ok: true, value: raw };
    case "integer":
    case "number": {
      if (raw.trim() === "" || !Number.isFinite(Number(raw))) return { ok: false, error: `expected ${t}, got ${show(raw)}` };
      return { ok: true, value: Number(raw) };
    }
    case "boolean": {
      const l = raw.toLowerCase();
      if (["true", "yes", "1", "on"].includes(l)) return { ok: true, value: true };
      if (["false", "no", "0", "off"].includes(l)) return { ok: true, value: false };
      return { ok: false, error: `expected boolean, got ${show(raw)}` };
    }
    case "array": {
      if (raw.trim().startsWith("[")) return parseJson(raw);
      return coerce(raw, s.items ?? {}); // single element; caller wraps
    }
    default:
      return parseJson(raw);
  }
}

function parseJson(raw: string): Coerced {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, error: `expected JSON, got ${show(raw)}` };
  }
}

export function isBooleanSchema(s: Schema): boolean {
  if (typesOf(s).length === 1 && typesOf(s)[0] === "boolean") return true;
  const alts: Schema[] | undefined = s.anyOf ?? s.oneOf;
  return !!alts && alts.some(isBooleanSchema) && alts.every((a) => isBooleanSchema(a) || typesOf(a).includes("null"));
}

export function isArraySchema(s: Schema): boolean {
  return typesOf(s).includes("array");
}
