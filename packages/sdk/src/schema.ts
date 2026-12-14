// The JSON Schema subset hx plugins declare. The host checks requests with it; the hx client checks flags with it.

type Schema = Record<string, unknown>;

export interface ValidateOptions {
  /** Append the offending value to a message. Leave unset wherever a value may be a secret. */
  got?: (value: unknown) => string;
  /** Ignore `additionalProperties`. */
  open?: boolean;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const typesOf = (s: Schema): string[] => s.type === undefined ? [] : ([] as string[]).concat(s.type as string | string[]);
const alternatives = (s: Schema) => (s.anyOf ?? s.oneOf) as Schema[] | undefined;

function typeOk(v: unknown, t: string): boolean {
  switch (t) {
    case "string": return typeof v === "string";
    case "integer": return Number.isInteger(v);
    case "number": return Number.isFinite(v);
    case "boolean": return typeof v === "boolean";
    case "null": return v === null;
    case "array": return Array.isArray(v);
    case "object": return isObject(v);
    default: return true;
  }
}

export function describeSchema(s: Schema): string {
  if (Array.isArray(s.enum)) return s.enum.map(String).join("|");
  const alts = alternatives(s);
  if (alts) return alts.map(describeSchema).join(" | ");
  const t = typesOf(s);
  if (t.includes("array")) return `${s.items ? describeSchema(s.items as Schema) : "value"}[]`;
  return t.join("|") || "value";
}

/** Every way `value` misses `schema`, as `<path>: <problem>`; empty when it fits. */
export function validate(value: unknown, schema: Schema, path: string, options: ValidateOptions = {}): string[] {
  const errors: string[] = [];
  const got = (v: unknown) => options.got ? ` (got ${options.got(v)})` : "";
  const walk = (v: unknown, s: Schema, p: string): void => {
    if (!s || typeof s !== "object") return;
    const alts = alternatives(s);
    if (alts && !alts.some(a => validate(v, a, p, options).length === 0)) {
      errors.push(`${p}: must be ${alts.map(describeSchema).join(" or ")}${got(v)}`);
      return;
    }
    for (const a of (s.allOf ?? []) as Schema[]) walk(v, a, p);
    if ("const" in s && v !== s.const) errors.push(`${p}: must be ${JSON.stringify(s.const)}`);
    if (Array.isArray(s.enum) && !s.enum.some(e => JSON.stringify(e) === JSON.stringify(v))) {
      errors.push(`${p}: must be one of ${s.enum.map(String).join(", ")}${got(v)}`);
      return;
    }
    const types = typesOf(s);
    if (types.length && !types.some(t => typeOk(v, t))) {
      errors.push(`${p}: expected ${types.join(" or ")}${options.got ? `, got ${options.got(v)}` : ""}`);
      return;
    }
    const limit = (key: string) => typeof s[key] === "number" ? s[key] as number : undefined;
    const check = (key: string, broken: (n: number) => boolean, message: (n: number) => string) => {
      const n = limit(key);
      if (n !== undefined && broken(n)) errors.push(`${p}: ${message(n)}`);
    };
    if (typeof v === "string") {
      check("minLength", n => v.length < n, n => `must be at least ${n} characters`);
      check("maxLength", n => v.length > n, n => `must be at most ${n} characters`);
      if (typeof s.pattern === "string" && !new RegExp(s.pattern, "u").test(v)) {
        // A host's caller reads words; the client's user also gets the pattern and what they typed.
        errors.push(`${p}: ${options.got ? `must match /${s.pattern}/${got(v)}` : "does not have the expected format"}`);
      }
    }
    if (typeof v === "number") {
      check("minimum", n => v < n, n => `must be >= ${n}`);
      check("maximum", n => v > n, n => `must be <= ${n}`);
      check("exclusiveMinimum", n => v <= n, n => `must be > ${n}`);
      check("exclusiveMaximum", n => v >= n, n => `must be < ${n}`);
      check("multipleOf", n => v % n !== 0, n => `must be a multiple of ${n}`);
    }
    if (Array.isArray(v)) {
      check("minItems", n => v.length < n, n => `needs at least ${n} item(s)`);
      check("maxItems", n => v.length > n, n => `allows at most ${n} item(s)`);
      if (s.items) v.forEach((item, i) => walk(item, s.items as Schema, `${p}[${i}]`));
    }
    if (isObject(v)) {
      for (const r of (s.required ?? []) as string[]) if (!(r in v)) errors.push(`${p}.${r}: required`);
      const properties = (s.properties ?? {}) as Record<string, Schema>;
      for (const [k, ps] of Object.entries(properties)) if (k in v) walk(v[k], ps, `${p}.${k}`);
      const extra = s.additionalProperties;
      if (!options.open && (extra === false || isObject(extra))) {
        // A key the schema does not name is caller input: it stays out of the message.
        for (const k of Object.keys(v).filter(k => !Object.hasOwn(properties, k))) {
          if (isObject(extra)) walk(v[k], extra, `${p}.*`);
          else { errors.push(`${p}: unknown field (expected ${Object.keys(properties).join(", ") || "none"})`); break; }
        }
      }
    }
  };
  walk(value, schema, path);
  return errors;
}
