// Small JSON Schema validator (the subset zod v4 emits) + string -> typed value coercion.
import type { Schema } from "./types.ts";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function typeOk(v: unknown, t: string): boolean {
  switch (t) {
    case "string": return typeof v === "string";
    case "integer": return typeof v === "number" && Number.isInteger(v);
    case "number": return typeof v === "number" && Number.isFinite(v);
    case "boolean": return typeof v === "boolean";
    case "null": return v === null;
    case "array": return Array.isArray(v);
    case "object": return isObj(v);
    default: return true;
  }
}

const show = (v: unknown) => (typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v) ?? String(v));
const typesOf = (s: Schema): string[] => (s.type === undefined ? [] : Array.isArray(s.type) ? s.type : [s.type]);

export function describeSchema(s: Schema): string {
  if (Array.isArray(s.enum)) return s.enum.map(String).join("|");
  const alts = s.anyOf ?? s.oneOf;
  if (Array.isArray(alts)) return alts.map(describeSchema).join(" | ");
  const t = typesOf(s);
  if (t.includes("array")) return `${s.items ? describeSchema(s.items) : "value"}[]`;
  return t.join("|") || "value";
}

export function validate(v: unknown, s: Schema, path: string): string[] {
  const errs: string[] = [];
  walk(v, s, path, errs);
  return errs;
}

function walk(v: unknown, s: Schema, p: string, errs: string[]): void {
  if (!s || typeof s !== "object") return;
  const alts: Schema[] | undefined = s.anyOf ?? s.oneOf;
  if (alts && !alts.some((a) => validate(v, a, p).length === 0)) {
    errs.push(`${p}: must be ${alts.map(describeSchema).join(" or ")} (got ${show(v)})`);
    return;
  }
  for (const a of s.allOf ?? []) walk(v, a, p, errs);
  if ("const" in s && v !== s.const) errs.push(`${p}: must be ${show(s.const)}`);
  if (Array.isArray(s.enum) && !s.enum.some((e: unknown) => JSON.stringify(e) === JSON.stringify(v))) {
    errs.push(`${p}: must be one of ${s.enum.map(String).join(", ")} (got ${show(v)})`);
    return;
  }
  const types = typesOf(s);
  if (types.length && !types.some((t) => typeOk(v, t))) {
    errs.push(`${p}: expected ${types.join(" or ")}, got ${show(v)}`);
    return;
  }
  if (typeof v === "string") {
    if (s.minLength !== undefined && v.length < s.minLength) errs.push(`${p}: must be at least ${s.minLength} characters`);
    if (s.maxLength !== undefined && v.length > s.maxLength) errs.push(`${p}: must be at most ${s.maxLength} characters`);
    if (typeof s.pattern === "string" && !new RegExp(s.pattern, "u").test(v)) errs.push(`${p}: must match /${s.pattern}/ (got ${show(v)})`);
  }
  if (typeof v === "number") {
    if (s.minimum !== undefined && v < s.minimum) errs.push(`${p}: must be >= ${s.minimum}`);
    if (s.maximum !== undefined && v > s.maximum) errs.push(`${p}: must be <= ${s.maximum}`);
    if (typeof s.exclusiveMinimum === "number" && v <= s.exclusiveMinimum) errs.push(`${p}: must be > ${s.exclusiveMinimum}`);
    if (typeof s.exclusiveMaximum === "number" && v >= s.exclusiveMaximum) errs.push(`${p}: must be < ${s.exclusiveMaximum}`);
    if (s.multipleOf !== undefined && v % s.multipleOf !== 0) errs.push(`${p}: must be a multiple of ${s.multipleOf}`);
  }
  if (Array.isArray(v)) {
    if (s.minItems !== undefined && v.length < s.minItems) errs.push(`${p}: needs at least ${s.minItems} item(s)`);
    if (s.maxItems !== undefined && v.length > s.maxItems) errs.push(`${p}: allows at most ${s.maxItems} item(s)`);
    if (s.items) v.forEach((item, i) => walk(item, s.items, `${p}[${i}]`, errs));
  }
  if (isObj(v)) {
    for (const r of s.required ?? []) if (!(r in v)) errs.push(`${p}.${r}: required`);
    for (const [k, ps] of Object.entries<Schema>(s.properties ?? {})) if (k in v) walk(v[k], ps, `${p}.${k}`, errs);
  }
}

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
