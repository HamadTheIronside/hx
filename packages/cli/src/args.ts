declare const HX_PUBLIC: boolean | undefined;
// Argument parsing: top-level routing prefix, per-operation flags, request building.
import { globalSyntax as flag } from "./global-syntax.ts";
import type { Deps, Flag, Operation } from "./types.ts";
import { HxError } from "./tailnet-inventory.ts";
import { coerce, isArraySchema, isBooleanSchema, validate } from "./validate.ts";

export interface Globals {
  json: boolean;
  full: boolean;
  yes: boolean;
  help: boolean;
  maxBytes?: number;
}

export interface Top {
  /** `@node`, `@all` or undefined. */
  selector?: string;
  globals: Globals;
  /** Positional words + flag tokens, globals removed, `--` section split off. */
  rest: string[];
  /** Everything after a literal `--` (for `run`). */
  passthrough?: string[];
  error?: string;
}

export function parseTop(argv: string[]): Top {
  const globals: Globals = { json: false, full: false, yes: false, help: false };
  let selector: string | undefined;
  const rest: string[] = [];
  let passthrough: string[] | undefined;
  let error: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      passthrough = argv.slice(i + 1);
      break;
    }
    if (selector === undefined && rest.length === 0 && a.startsWith("@") && a.length > 1) selector = a.slice(1);
    else if (a === flag.json) globals.json = true;
    else if (a === flag.maxBytes || a.startsWith(`${flag.maxBytes}=`)) {
      const raw = a === flag.maxBytes ? argv[++i] : a.slice(flag.maxBytes.length + 1);
      if (globals.maxBytes !== undefined || !raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) {
        error = `${flag.maxBytes} needs one positive integer`;
      } else globals.maxBytes = Number(raw);
    }
    else if (a === flag.full) globals.full = true;
    else if (a === flag.yes || a === "-y") globals.yes = true;
    else if (a === flag.help || a === "-h") globals.help = true;
    else rest.push(a);
  }
  return { selector, globals, rest, passthrough, error };
}

export type FlagValues = Map<string, string[]>;

export interface ParsedOp {
  values: FlagValues;
  bodyRaw?: string;
  errors: string[];
}

const looksLikeFlag = (s: string) => /^--[A-Za-z]/.test(s);

export function parseOpArgs(op: Operation, args: string[]): ParsedOp {
  const byName = new Map<string, Flag>(op.flags.map((f) => [f.name, f]));
  const values: FlagValues = new Map();
  const errors: string[] = [];
  let bodyRaw: string | undefined;
  const add = (name: string, v: string) => values.set(name, [...(values.get(name) ?? []), v]);

  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (!looksLikeFlag(tok)) {
      errors.push(`unexpected argument ${JSON.stringify(tok)} (flags look like --name value)`);
      continue;
    }
    let name = tok.slice(2);
    let inline: string | undefined;
    const eq = name.indexOf("=");
    if (eq >= 0) {
      inline = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    if (name === "body" && op.rawBody) {
      const v = inline ?? args[++i];
      if (v === undefined) errors.push("--body needs a JSON value");
      else bodyRaw = v;
      continue;
    }
    let negate = false;
    let flag = byName.get(name);
    if (!flag && name.startsWith("no-") && byName.has(name.slice(3)) && isBooleanSchema(byName.get(name.slice(3))!.schema)) {
      negate = true;
      flag = byName.get(name.slice(3));
      name = name.slice(3);
    }
    if (flag?.secret) {
      errors.push(`--${name} is write-only: hx reads it from a hidden prompt or stdin, never from the command line`);
      if (inline === undefined && args[i + 1] !== undefined && !looksLikeFlag(args[i + 1]!)) i++;
      continue;
    }
    if (!flag) {
      errors.push(`unknown flag --${name}${suggest(name, op)}`);
      if (inline === undefined && args[i + 1] !== undefined && !looksLikeFlag(args[i + 1]!)) i++;
      continue;
    }
    if (isBooleanSchema(flag.schema)) {
      if (negate) add(name, "false");
      else if (inline !== undefined) add(name, inline);
      else if (args[i + 1] !== undefined && /^(true|false)$/i.test(args[i + 1]!)) add(name, args[++i]!);
      else add(name, "true");
      continue;
    }
    const v = inline ?? args[i + 1];
    if (v === undefined || (inline === undefined && looksLikeFlag(v))) {
      errors.push(`--${name} needs a value (${flagType(flag)})`);
      continue;
    }
    if (inline === undefined) i++;
    add(name, v);
  }
  return { values, bodyRaw, errors };
}

function flagType(f: Flag): string {
  return f.schema.enum ? f.schema.enum.join("|") : (f.schema.type ?? "value").toString();
}

function suggest(name: string, op: Operation): string {
  const best = op.flags
    .map((f) => ({ f, d: distance(name, f.name) }))
    .filter((x) => x.d <= Math.max(2, Math.floor(name.length / 3)))
    .sort((a, b) => a.d - b.d)[0];
  return best ? ` (did you mean --${best.f.name}?)` : op.flags.length ? ` (available: ${op.flags.map((f) => "--" + f.name).join(" ")})` : "";
}

export function distance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length]![b.length]!;
}

export interface BuiltRequest {
  path: string;
  query: string;
  body?: unknown;
  file?: string;
}

/** A flag the user must type. A confirm operation's `confirm` is the client's to send (`--yes` or the prompt), even when the body schema requires it. */
export const mustType = (op: Operation, f: Flag): boolean => f.required && !f.secret && !(op.confirm && f.in === "body" && f.prop === "confirm");

/** Validate parsed flags against the schemas and assemble the request pieces. */
export function buildRequest(op: Operation, parsed: ParsedOp, confirmed: boolean): { req?: BuiltRequest; errors: string[] } {
  const errors = [...parsed.errors];
  const typed = new Map<Flag, unknown>();

  for (const f of op.flags) {
    const raws = parsed.values.get(f.name);
    if (!raws) {
      // A write-only field is filled from a prompt or stdin once the rest parses; it is never missing as a flag.
      if (mustType(op, f)) errors.push(`missing required flag --${f.name} (${flagType(f)}${f.description ? ": " + f.description : ""})`);
      continue;
    }
    const isArr = isArraySchema(f.schema);
    if (!isArr && raws.length > 1) {
      errors.push(`--${f.name} given more than once`);
      continue;
    }
    const items: unknown[] = [];
    let failed = false;
    for (const raw of raws) {
      const c = coerce(raw, f.schema);
      if (!c.ok) {
        errors.push(`--${f.name}: ${f.secret ? "the value does not fit the host's schema (not shown)" : c.error}`);
        failed = true;
        break;
      }
      if (isArr && Array.isArray(c.value)) items.push(...c.value);
      else items.push(c.value);
    }
    if (failed) continue;
    const value = isArr ? items : items[0];
    const problems = validate(value, f.schema, `--${f.name}`);
    // A write-only value never appears in a message.
    if (problems.length) errors.push(...(f.secret ? [`--${f.name}: the value does not fit the host's schema (not shown)`] : problems));
    else typed.set(f, value);
  }

  let rawBody: unknown;
  if (op.rawBody) {
    if (parsed.bodyRaw !== undefined) {
      try {
        rawBody = JSON.parse(parsed.bodyRaw);
        errors.push(...validate(rawBody, op.rawBody.schema, "--body"));
      } catch {
        errors.push("--body: expected JSON");
      }
    } else if (op.rawBody.required) errors.push("missing required flag --body (JSON)");
  }
  if (errors.length) return { errors };

  return { errors, req: assembleRequest(op, typed, rawBody, confirmed) };
}

/** Assemble validated JSON values without going through CLI string coercion. */
export function assembleRequest(op: Operation, typed: Map<Flag, unknown>, rawBody: unknown, confirmed: boolean): BuiltRequest {
  let path = op.path;
  let file: string | undefined;
  const query = new URLSearchParams();
  const body: Record<string, unknown> = Object.create(null);
  for (const f of op.flags) {
    const v = typed.get(f);
    if (v === undefined) continue;
    if (f.in === "path") path = path.replace(`{${f.prop}}`, encodeURIComponent(String(v)));
    else if (f.in === "query") {
      for (const item of Array.isArray(v) ? v : [v]) query.append(f.prop, typeof item === "object" ? JSON.stringify(item) : String(item));
    } else if (f.in === "local") file = String(v);
    else body[f.prop] = v;
  }
  let finalBody: unknown = op.rawBody ? rawBody : op.hasBody ? body : undefined;
  if (op.confirm && confirmed && finalBody && typeof finalBody === "object" && !Array.isArray(finalBody)) {
    (finalBody as Record<string, unknown>).confirm = true;
  } else if (op.confirm && confirmed && op.hasBody === false) {
    finalBody = { confirm: true };
  }
  if (typeof HX_PUBLIC === "undefined" && ((op.id === "nextcloud.upload" || op.id === "media.intakeStage") && confirmed)) { query.set("confirm", "true"); finalBody = undefined; }
  return { path, query: query.toString(), body: finalBody, ...(file === undefined ? {} : { file }) };
}

/** The most a `-` value reads when the field's schema sets no `maxLength`. */
export const MAX_STDIN_BYTES = 16 * 1024 * 1024;

/** A field that takes stdin and was given as `-` gets stdin's text, read once, before anything is validated or sent. */
export async function readStdinValues(ops: readonly Operation[], parsed: ParsedOp[], deps: Pick<Deps, "readStdin">): Promise<void> {
  const fields = new Map(ops.flatMap((op) => op.flags.filter((f) => f.stdin).map((f) => [f.name, f] as const)));
  const dashed = [...fields.values()].filter((f) => parsed.some((p) => p.values.get(f.name)?.includes("-")));
  if (!dashed.length || parsed.some((p) => p.errors.length)) return;
  const [field] = dashed;
  if (dashed.length > 1) throw new HxError(`only one field can read stdin; ${dashed.map((f) => "--" + f.name).join(" and ")} both ask for it`, 2);
  if (!deps.readStdin) throw new HxError(`--${field!.name} -: this client cannot read stdin`, 2);
  // Text that can travel as a file instead has no limit of its own.
  const max = field!.uploadOver ? Number.MAX_SAFE_INTEGER : typeof field!.schema.maxLength === "number" ? field!.schema.maxLength * 4 : MAX_STDIN_BYTES;
  let value: string;
  try { value = await deps.readStdin(max); }
  catch (e) { throw new HxError(`--${field!.name} -: ${(e as Error).message}; nothing was sent`, 2); }
  for (const p of parsed) if (p.values.get(field!.name)?.includes("-")) p.values.set(field!.name, [value]);
}

/**
 * A write-only field (a secret) comes from a hidden terminal prompt or stdin, once, after the other flags parsed.
 * Nothing about the value reaches an error message.
 */
export async function readWriteOnly(ops: readonly Operation[], parsed: ReturnType<typeof parseOpArgs>[], deps: Pick<Deps, "readSecret">): Promise<void> {
  const names = new Set(ops.flatMap((op) => op.flags.filter((f) => f.secret).map((f) => f.name)));
  if (!names.size || parsed.some((p) => p.errors.length)) return;
  if (names.size > 1) throw new HxError(`this operation has more than one write-only field (${[...names].map((n) => "--" + n).join(", ")}); hx reads only one`, 2);
  const [name] = names;
  if (!deps.readSecret) throw new HxError(`--${name} is write-only and this client cannot read a hidden value`, 2);
  let value: string | undefined;
  try { value = await deps.readSecret(); } catch { value = undefined; }
  if (!value) throw new HxError(`expected --${name} from a hidden prompt or stdin (non-empty UTF-8); nothing was sent`, 2);
  for (const p of parsed) p.values.set(name!, [value]);
}
