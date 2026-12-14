// Human-readable output, driven by the response's JSON Schema.
//
// Display hints come from the contract (`x-hx-format`, `x-hx-summary`, see apps/hx/contract/README.md);
// without a hint, key names decide (`*Bytes`, `*Pct`, `*At`, `*TempC`, ...). Raw JSON never appears
// in this output: nested values become key/value sections, tables, or one-line summaries.
import type { Schema } from "./types.ts";

export interface FormatOpts {
  /** Terminal width in columns. */
  width: number;
  /** ANSI styling (headers, levels). */
  color: boolean;
  /** Epoch ms used for relative times ("3 h ago"). */
  now: number;
  /** Show all nested detail (full nested tables, every row). */
  full: boolean;
  /** Override the bundled site timezone (e.g. for fixtures). */
  timeZone?: string;
}

const DEFAULT_OPTS: FormatOpts = { width: 120, color: false, now: 0, full: false };

type Style = "ok" | "warn" | "crit";
interface Cell {
  t: string;
  style?: Style;
  /** Numbers and timestamps: never cut to fit a column. */
  fixed?: boolean;
}
type Fmt = "kib-per-sec" | "bytes" | "bytes-per-sec" | "bytes-per-day" | "percent" | "epoch-ms" | "epoch-s" | "duration-ms" | "duration-s" | "celsius" | "iso" | "hidden";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isScalar = (v: unknown): boolean => v === null || v === undefined || typeof v !== "object";

const FORMAT_KEY = "x-hx-format";
const SUMMARY_KEY = "x-hx-summary";
const MAX_INLINE_FIELDS = 4;
const MAX_SUMMARY_ITEMS = 3;
const NESTED_ROWS = 100;
const CARD_ROWS = 6;
const SHORT_DETAIL_LINES = 8;
const KEY_FIELDS = ["name", "id", "title", "label", "unit", "host"];

// ---- schema -------------------------------------------------------------------------------------

/** Flatten `allOf`, nullable `type` arrays and `T | null` unions into one plain schema; outer hints win. */
function norm(schema: Schema | undefined): Schema {
  if (!schema || typeof schema !== "object") return {};
  let s: Schema = { ...schema };
  if (Array.isArray(s.allOf)) {
    const merged: Schema = { ...s };
    delete merged.allOf;
    const props: Record<string, Schema> = { ...(s.properties ?? {}) };
    for (const part of (s.allOf as Schema[]).map(norm)) {
      Object.assign(props, part.properties ?? {});
      if (part.type && !merged.type) merged.type = part.type;
      if (isObj(part.additionalProperties) && !isObj(merged.additionalProperties)) merged.additionalProperties = part.additionalProperties;
      if (part.items && !merged.items) merged.items = part.items;
      for (const k of [FORMAT_KEY, SUMMARY_KEY]) if (part[k] !== undefined && merged[k] === undefined) merged[k] = part[k];
    }
    if (Object.keys(props).length) merged.properties = props;
    s = merged;
  }
  if (Array.isArray(s.type)) {
    const t = s.type.filter((x: string) => x !== "null");
    s.type = t.length === 1 ? t[0] : undefined;
  }
  for (const k of ["anyOf", "oneOf"]) {
    if (!Array.isArray(s[k])) continue;
    const members = (s[k] as Schema[]).map(norm).filter((m) => m.type !== "null" && !("const" in m && m.const === null));
    if (members.length === 1) {
      const outer = Object.fromEntries(Object.entries(s).filter(([key]) => key !== k));
      s = { ...members[0], ...outer };
    }
  }
  return s;
}

const hintOf = (s: Schema): Fmt | undefined => (typeof s[FORMAT_KEY] === "string" ? (s[FORMAT_KEY] as Fmt) : undefined);
const summaryKeysOf = (s: Schema): string[] | undefined =>
  Array.isArray(s[SUMMARY_KEY]) && s[SUMMARY_KEY].every((k: unknown) => typeof k === "string") ? (s[SUMMARY_KEY] as string[]) : undefined;

/** The schema of one property of an object schema, and whether the schema named it. */
function propSchema(parent: Schema, key: string): { schema: Schema; known: boolean } {
  const p = parent.properties?.[key];
  if (p) return { schema: norm(p), known: true };
  return { schema: isObj(parent.additionalProperties) ? norm(parent.additionalProperties as Schema) : {}, known: false };
}

function orderedKeys(obj: Record<string, unknown>, schema: Schema): string[] {
  const named = Object.keys(schema.properties ?? {}).filter((k) => k in obj);
  return [...named, ...Object.keys(obj).filter((k) => !named.includes(k))];
}

// ---- scalar formatting --------------------------------------------------------------------------

const ISO_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)$/;

function heuristic(key: string, v: unknown): Fmt | undefined {
  if (typeof v === "string") return ISO_RE.test(v) ? "iso" : undefined;
  if (typeof v !== "number") return undefined;
  if (/KiBs$/.test(key)) return "kib-per-sec";
  if (/[Bb]ytesPer(Sec|Second)$/.test(key) || /Bps$/.test(key)) return "bytes-per-sec";
  if (/[Bb]ytesPerDay$/.test(key)) return "bytes-per-day";
  if (/Bytes$/.test(key) || /^bytes([A-Z]|$)/.test(key)) return "bytes";
  if (/(Pct|Percent)$/.test(key) || key === "percent" || key === "pct") return "percent";
  if (/(temp|crit|max|highest|lowest|package|nvme|core)C$/i.test(key)) return "celsius";
  if (/(At|Since)$/.test(key) || key === "at") return v >= 1e11 ? "epoch-ms" : v >= 1e8 ? "epoch-s" : undefined;
  if (/Ms$/.test(key)) return "duration-ms";
  if (/(Seconds|Sec)$/.test(key) || /^seconds[A-Z]/.test(key)) return "duration-s";
  return undefined;
}

const trim = (n: number, digits: number): string => {
  const s = n.toFixed(digits);
  return s.includes(".") ? s.replace(/\.?0+$/, "") : s;
};

function num(n: number): string {
  if (Number.isInteger(n)) return String(n);
  return trim(n, Math.abs(n) >= 100 ? 1 : 2);
}

export function bytes(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  const sign = n < 0 ? "-" : "";
  let v = Math.abs(n);
  if (v < 1024) return `${sign}${num(v)} B`;
  const units = ["KiB", "MiB", "GiB", "TiB", "PiB", "EiB"];
  let i = -1;
  do {
    v /= 1024;
    i++;
  } while (v >= 1024 && i < units.length - 1);
  const digits = v < 10 ? 2 : v < 100 ? 1 : 0;
  let s = v.toFixed(digits);
  if (Number(s) >= 1024 && i < units.length - 1) {
    s = (v / 1024).toFixed(2);
    i++;
  }
  return `${sign}${s} ${units[i]}`;
}

export function duration(seconds: number): string {
  if (!Number.isFinite(seconds)) return String(seconds);
  const sign = seconds < 0 ? "-" : "";
  const s = Math.floor(Math.abs(seconds));
  const parts: [number, string][] = [
    [Math.floor(s / 86400), "d"],
    [Math.floor((s % 86400) / 3600), "h"],
    [Math.floor((s % 3600) / 60), "min"],
    [s % 60, "s"],
  ];
  const first = parts.findIndex(([n]) => n > 0);
  if (first < 0) return "0 s";
  return sign + parts.slice(first, first + 2).filter(([n]) => n > 0).map(([n, u]) => `${n} ${u}`).join(" ");
}

function durationMs(ms: number): string {
  return Math.abs(ms) < 1000 ? `${num(ms)} ms` : duration(ms / 1000);
}

declare const SITE_TIMEZONE: string | undefined;
const siteZone = typeof SITE_TIMEZONE === "string" ? SITE_TIMEZONE : "UTC";
const dateFormats = new Map<string, Intl.DateTimeFormat>();

/** Render the instant in the site timezone, including its DST-aware zone marker. */
export function siteStamp(ms: number, timeZone = siteZone, seconds = false): string {
  if (!Number.isFinite(new Date(ms).getTime())) return String(ms);
  const key = `${timeZone}:${seconds}`;
  let formatter = dateFormats.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}), hourCycle: "h23", timeZoneName: "short" });
    dateFormats.set(key, formatter);
  }
  const p = Object.fromEntries(formatter.formatToParts(ms).map(({ type, value }) => [type, value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}${seconds ? `:${p.second}` : ""} ${p.timeZoneName}`;
}

function relative(ms: number, now: number): string {
  const diff = Math.round((now - ms) / 1000);
  const a = Math.abs(diff);
  if (a < 60) return "just now";
  const [n, unit] = a < 3600 ? [Math.floor(a / 60), "min"] : a < 86400 ? [Math.floor(a / 3600), "h"] : [Math.floor(a / 86400), "d"];
  return diff > 0 ? `${n} ${unit} ago` : `in ${n} ${unit}`;
}

function epoch(ms: number, opts: FormatOpts, withRelative: boolean): string {
  if (!Number.isFinite(ms) || Number.isNaN(new Date(ms).getTime())) return String(ms);
  const local = siteStamp(ms, opts.timeZone);
  return withRelative ? `${local} (${relative(ms, opts.now)})` : local;
}

const LEVEL_STYLE: Record<string, Style> = {
  ok: "ok", healthy: "ok", up: "ok", passed: "ok",
  warn: "warn", stale: "warn", missed: "warn", degraded: "warn",
  crit: "crit", failed: "crit", down: "crit", missing: "crit",
};

/** Format one scalar. `detail` adds the relative time to timestamps (key/value views, not table cells). */
function scalarCell(v: unknown, key: string, schema: Schema, opts: FormatOpts, detail: boolean, inherited?: Fmt): Cell {
  const c = scalarText(v, key, schema, opts, detail, inherited);
  return typeof v === "number" || typeof v === "boolean" || v === null || v === undefined || (typeof v === "string" && ISO_RE.test(v)) ? { ...c, fixed: true } : c;
}

function scalarText(v: unknown, key: string, schema: Schema, opts: FormatOpts, detail: boolean, inherited?: Fmt): Cell {
  if (v === null || v === undefined) return { t: "-" };
  if (typeof v === "boolean") return { t: v ? "yes" : "no" };
  const fmt = hintOf(schema) ?? inherited ?? heuristic(key, v);
  if (typeof v === "number") {
    switch (fmt) {
      case "bytes": return { t: bytes(v) };
      case "kib-per-sec": return { t: `${bytes(v * 1024)}/s` };
      case "bytes-per-sec": return { t: `${bytes(v)}/s` };
      case "bytes-per-day": return { t: `${bytes(v)}/day` };
      case "percent": return { t: `${trim(v, 1)} %` };
      case "epoch-ms": return { t: epoch(v, opts, detail) };
      case "epoch-s": return { t: epoch(v * 1000, opts, detail) };
      case "duration-ms": return { t: durationMs(v) };
      case "duration-s": return { t: duration(v) };
      case "celsius": return { t: `${trim(v, 1)} °C` };
      default: return { t: num(v) };
    }
  }
  if (typeof v === "string") {
    if (fmt === "iso" || (fmt === undefined && ISO_RE.test(v))) {
      const ms = Date.parse(v);
      if (!Number.isNaN(ms)) return { t: epoch(ms, opts, detail) };
    }
    const t = v.replace(/\s+/g, " ").trim();
    const levelField = key === "level" || key === "verdict" || key === "severity" || (Array.isArray(schema.enum) && schema.enum.some((e: unknown) => e === "ok" || e === "crit"));
    return { t, style: levelField ? LEVEL_STYLE[t.toLowerCase()] : undefined };
  }
  return { t: String(v) };
}

// ---- labels -------------------------------------------------------------------------------------

const UNIT_SUFFIX = /([Bb]ytesPer(?:Second|Sec|Day)|KiBs|Bytes|Pct|Percent|Ms|Seconds|Sec|Bps|C)$/;

function words(key: string): string {
  const w = key
    .replace(/^_+/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-z])(\d)/g, "$1 $2")
    .replace(/[_.-]+/g, " ")
    .trim()
    .toLowerCase();
  return w.charAt(0).toUpperCase() + w.slice(1);
}

/** Labels for the keys of one object: units named by the key are dropped (the value shows them), unless that makes two labels equal. */
function labelsFor(keys: string[], schema: Schema, formatted: (k: string) => boolean): Map<string, string> {
  const isMap = isObj(schema.additionalProperties) || schema.propertyNames !== undefined;
  const stripped = keys.map((k) => {
    if (isMap && !schema.properties?.[k]) return k; // the keys of a map are data: shown as they are
    const base = formatted(k) ? k.replace(UNIT_SUFFIX, "") : k;
    return words(base || k);
  });
  const counts = new Map<string, number>();
  for (const l of stripped) counts.set(l, (counts.get(l) ?? 0) + 1);
  return new Map(keys.map((k, i) => [k, counts.get(stripped[i]!)! > 1 ? (isMap && !schema.properties?.[k] ? k : words(k)) : stripped[i]!]));
}

// ---- summaries ----------------------------------------------------------------------------------

function summaryKeys(items: Record<string, unknown>[], schema: Schema): string[] | undefined {
  const given = summaryKeysOf(schema);
  if (given) return given;
  const k = KEY_FIELDS.find((f) => items.some((it) => typeof it[f] === "string" || typeof it[f] === "number"));
  return k ? [k] : undefined;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** `k v, k v` for a flat object. */
function flatInline(o: Record<string, unknown>, schema: Schema, opts: FormatOpts): string {
  const keys = orderedKeys(o, schema).filter((k) => o[k] !== null && o[k] !== undefined);
  const labels = labelsFor(keys, schema, (k) => hintOf(propSchema(schema, k).schema) !== undefined || UNIT_SUFFIX.test(k));
  return keys.map((k) => `${((l) => l.charAt(0).toLowerCase() + l.slice(1))(labels.get(k) ?? k)} ${scalarOrList(o[k], k, propSchema(schema, k).schema, opts)}`).join(", ");
}

/** Only scalars, and few enough to read on one line. */
const isFlat = (o: Record<string, unknown>): boolean => Object.values(o).every(isScalar);
const isCompact = (o: Record<string, unknown>): boolean => isFlat(o) && Object.values(o).filter((v) => v !== null && v !== undefined).length <= MAX_INLINE_FIELDS;

function scalarOrList(v: unknown, key: string, schema: Schema, opts: FormatOpts): string {
  if (Array.isArray(v)) {
    const item = norm(schema.items);
    return v.length ? v.map((x) => scalarCell(x, key, item, opts, false, hintOf(schema)).t).join(", ") : "-";
  }
  return scalarCell(v, key, schema, opts, false).t;
}

function pick(o: Record<string, unknown>, keys: string[], schema: Schema, opts: FormatOpts): string {
  return keys.map((k) => scalarOrList(o[k], k, propSchema(schema, k).schema, opts)).join(" ");
}

/** One line for a nested value: key fields via `x-hx-summary`, else a count, else the flat fields. */
function summarize(v: unknown, key: string, schema: Schema, opts: FormatOpts): string {
  if (v === null || v === undefined) return "-";
  if (Array.isArray(v)) {
    if (v.length === 0) return "-";
    const objs = v.filter(isObj);
    if (objs.length !== v.length) return v.map((x) => (isScalar(x) ? scalarCell(x, key, norm(schema.items), opts, false, hintOf(schema)).t : summarize(x, key, norm(schema.items), opts))).join(", ");
    const item = norm(schema.items);
    const keys = summaryKeys(objs, schema);
    if (!keys) return plural(v.length, "item", "items");
    const shown = objs.slice(0, opts.full ? objs.length : MAX_SUMMARY_ITEMS).map((o) => pick(o, keys, item, opts));
    return shown.join(", ") + (shown.length < objs.length ? ` +${objs.length - shown.length}` : "");
  }
  if (isObj(v)) {
    const keys = summaryKeysOf(schema);
    if (keys) return pick(v, keys, schema, opts);
    if (isCompact(v)) return Object.keys(v).length ? flatInline(v, schema, opts) : "-";
    return plural(Object.keys(v).length, "field", "fields");
  }
  return scalarCell(v, key, schema, opts, false).t;
}

// ---- layout -------------------------------------------------------------------------------------

const ANSI = { bold: "\x1b[1m", ok: "\x1b[32m", warn: "\x1b[33m", crit: "\x1b[31m", reset: "\x1b[0m" };

function paint(text: string, style: Style | "bold" | undefined, opts: FormatOpts): string {
  return opts.color && style && text ? ANSI[style] + text + ANSI.reset : text;
}

function clip(s: string, width: number): string {
  return s.length <= width ? s : width <= 1 ? s.slice(0, width) : s.slice(0, width - 1) + "…";
}

function wrap(text: string, width: number): string[] {
  if (width < 12 || text.length <= width) return [text];
  const lines: string[] = [];
  let cur = "";
  for (const word of text.split(" ")) {
    if (cur && cur.length + 1 + word.length > width) {
      lines.push(cur);
      cur = word;
    } else cur = cur ? `${cur} ${word}` : word;
  }
  lines.push(cur);
  return lines.flatMap((l) => (l.length > width ? l.match(new RegExp(`.{1,${width}}`, "g")) ?? [l] : [l]));
}

interface Column {
  key: string;
  header: string;
  nested: boolean;
  cells: Cell[];
}

const empty = (v: unknown) => v === null || v === undefined || (Array.isArray(v) && v.length === 0);

class Renderer {
  constructor(readonly opts: FormatOpts) {}

  /** Any value, at the top level or as a section body. */
  value(v: unknown, schema: Schema, indent: number): string[] {
    const pad = " ".repeat(indent);
    if (Array.isArray(v)) {
      if (v.length === 0) return [pad + "(none)"];
      if (v.every(isObj)) return this.table(v as Record<string, unknown>[], norm(schema.items), indent, 0);
      return v.map((x) => pad + (isScalar(x) ? scalarCell(x, "", norm(schema.items), this.opts, true, hintOf(schema)).t : summarize(x, "", norm(schema.items), this.opts)));
    }
    if (isObj(v)) {
      const keys = Object.keys(v);
      if (keys.length === 0) return [pad + "(empty)"];
      if (keys.length === 1 && v.ok === true) return [pad + "ok"];
      const lines = this.fields(v, schema, indent, 0);
      return lines.length ? lines : [pad + "(empty)"];
    }
    return wrap(scalarCell(v, "", schema, this.opts, true).t, this.opts.width - indent).map((l) => pad + l);
  }

  /** An object: aligned scalar lines first, then one section per nested value. */
  fields(obj: Record<string, unknown>, schema: Schema, indent: number, depth: number, only?: (k: string) => boolean): string[] {
    const pad = " ".repeat(indent);
    const keys = orderedKeys(obj, schema).filter((k) => obj[k] !== null && obj[k] !== undefined && hintOf(propSchema(schema, k).schema) !== "hidden" && (!only || only(k)));
    const labels = labelsFor(keys, schema, (k) => isScalar(obj[k]) && (hintOf(propSchema(schema, k).schema) !== undefined || UNIT_SUFFIX.test(k)));
    const lines: string[] = [];
    const inline: [string, string, Style | undefined][] = [];
    const sections: { title: string; body: string[] }[] = [];

    for (const k of keys) {
      const v = obj[k];
      const { schema: ps } = propSchema(schema, k);
      const label = labels.get(k) ?? k;
      if (isScalar(v)) {
        const c = scalarCell(v, k, ps, this.opts, true);
        inline.push([label, c.t, c.style]);
      } else if (Array.isArray(v)) {
        if (v.length === 0) inline.push([label, "-", undefined]);
        else if (!v.every(isObj)) inline.push([label, summarize(v, k, ps, this.opts), undefined]);
        else if (summaryKeysOf(ps) && !this.opts.full) inline.push([label, summarize(v, k, ps, this.opts), undefined]);
        else sections.push({ title: `${label} (${v.length})`, body: this.table(v as Record<string, unknown>[], norm(ps.items), indent + 2, depth + 1) });
      } else if (isObj(v)) {
        const flat = isCompact(v);
        if (Object.keys(v).length === 0) inline.push([label, "-", undefined]);
        else if ((summaryKeysOf(ps) && !this.opts.full) || flat) inline.push([label, summarize(v, k, ps, this.opts), undefined]);
        else sections.push({ title: label, body: this.fields(v, ps, indent + 2, depth + 1) });
      }
    }

    const w = Math.max(0, ...inline.map(([l]) => l.length));
    const valueWidth = Math.max(20, this.opts.width - indent - w - 2);
    for (const [label, text, style] of inline) {
      const parts = wrap(text, valueWidth);
      parts.forEach((p, i) => lines.push(`${pad}${(i === 0 ? label : "").padEnd(w)}  ${paint(p, style, this.opts)}`.trimEnd()));
    }
    for (const s of sections) {
      if (lines.length && depth < 2) lines.push("");
      lines.push(pad + paint(s.title, "bold", this.opts), ...s.body);
    }
    return lines;
  }

  /** Rows as a table; too wide for the terminal: cards for a few rows, narrowed columns for many. */
  table(rows: Record<string, unknown>[], rowSchema: Schema, indent: number, depth: number): string[] {
    const pad = " ".repeat(indent);
    const keySet: string[] = [];
    for (const r of rows) for (const k of Object.keys(r)) if (!keySet.includes(k)) keySet.push(k);
    const props = Object.keys(rowSchema.properties ?? {});
    const keys = [...props.filter((k) => keySet.includes(k)), ...keySet.filter((k) => !props.includes(k))].filter(
      (k) => hintOf(propSchema(rowSchema, k).schema) !== "hidden" && !rows.every((r) => empty(r[k])),
    );

    const shown = this.opts.full || depth === 0 ? rows : rows.slice(0, NESTED_ROWS);
    const labels = labelsFor(keys, rowSchema, (k) => hintOf(propSchema(rowSchema, k).schema) !== undefined || UNIT_SUFFIX.test(k));
    const cols: Column[] = keys.map((k) => {
      const ps = propSchema(rowSchema, k).schema;
      const nested = rows.some((r) => !isScalar(r[k]) && !(Array.isArray(r[k]) && (r[k] as unknown[]).every(isScalar)));
      return {
        key: k,
        header: (labels.get(k) ?? k).toUpperCase(),
        nested,
        cells: shown.map((r) => (nested || Array.isArray(r[k]) ? { t: summarize(r[k], k, ps, this.opts) } : scalarCell(r[k], k, ps, this.opts, false))),
      };
    });
    const more = rows.length > shown.length ? [`${pad}… ${rows.length - shown.length} more (use --full)`] : [];
    const avail = this.opts.width - indent;
    const natural = (cs: Column[]) => cs.map((c) => Math.max(c.header.length, ...c.cells.map((x) => x.t.length)));
    const total = (ws: number[]) => ws.reduce((a, b) => a + b, 0) + 2 * Math.max(0, ws.length - 1);

    if (total(natural(cols)) <= avail) return [...this.grid(cols, natural(cols), pad), ...more, ...this.detail(shown, rowSchema, cols, indent, depth)];
    const few = rows.length <= CARD_ROWS;
    if (few && (this.opts.full || cols.some((c) => c.nested))) return this.cards(shown, rowSchema, cols, indent, depth).concat(more);

    // Too wide: narrow the text columns (never numbers or times); leave out nested summaries first.
    let use = cols;
    if (use.some((c) => c.nested) && use.some((c) => !c.nested)) use = use.filter((c) => !c.nested);
    const floorOf = (c: Column) => {
      const nat = Math.max(c.header.length, ...c.cells.map((x) => x.t.length));
      return c.cells.every((x) => x.fixed) ? nat : Math.min(nat, Math.max(c.header.length, 14));
    };
    if (few && total(use.map(floorOf)) > avail) return this.cards(shown, rowSchema, cols, indent, depth).concat(more);
    let hiddenCols = cols.length - use.length;
    while (use.length > 1 && total(use.map(floorOf)) > avail) {
      use = use.slice(0, -1);
      hiddenCols++;
    }
    const floor = use.map(floorOf);
    const ws = natural(use);
    while (total(ws) > avail) {
      let i = -1;
      for (let j = 0; j < ws.length; j++) if (ws[j]! > floor[j]! && (i < 0 || ws[j]! > ws[i]!)) i = j;
      if (i < 0) break;
      ws[i]!--;
    }
    const out = [...this.grid(use, ws, pad), ...more];
    if (hiddenCols > 0) out.push(`${pad}(${plural(hiddenCols, "column", "columns")} not shown at this width; --json has everything)`);
    return out;
  }

  private grid(cols: Column[], widths: number[], pad: string): string[] {
    const n = cols.length;
    const rowCount = cols[0]?.cells.length ?? 0;
    const line = (cells: Cell[], header: boolean) =>
      pad +
      cells
        .map((c, i) => {
          const text = clip(c.t, widths[i]!);
          const painted = paint(text, header ? "bold" : c.style, this.opts);
          return i === n - 1 ? painted : painted + " ".repeat(widths[i]! - text.length);
        })
        .join("  ")
        .trimEnd();
    return [line(cols.map((c) => ({ t: c.header })), true), ...Array.from({ length: rowCount }, (_, r) => line(cols.map((c) => c.cells[r]!), false))];
  }

  /** One key/value block per row, titled by the row's first scalar column. */
  private cards(rows: Record<string, unknown>[], rowSchema: Schema, cols: Column[], indent: number, depth: number): string[] {
    const lines: string[] = [];
    const first = cols.find((c) => !c.nested);
    rows.forEach((r, i) => {
      if (i > 0) lines.push("");
      lines.push(" ".repeat(indent) + paint(first ? first.cells[i]!.t : `#${i + 1}`, "bold", this.opts));
      lines.push(...this.fields(r, rowSchema, indent + 2, depth + 1, (k) => k !== first?.key));
    });
    return lines;
  }

  /** Nested detail under a table that fits: shown when short, or with --full. */
  private detail(rows: Record<string, unknown>[], rowSchema: Schema, cols: Column[], indent: number, depth: number): string[] {
    const nested = new Set(cols.filter((c) => c.nested).map((c) => c.key));
    if (!nested.size) return [];
    const first = cols.find((c) => !c.nested);
    const blocks: string[][] = [];
    rows.forEach((r, i) => {
      const body = this.fields(r, rowSchema, indent + 2, depth + 1, (k) => nested.has(k) && !empty(r[k]));
      if (body.length) blocks.push([" ".repeat(indent) + paint(first ? first.cells[i]!.t : `#${i + 1}`, "bold", this.opts), ...body]);
    });
    const lines = blocks.flat();
    return this.opts.full || lines.length <= SHORT_DETAIL_LINES ? ["", ...lines] : [];
  }
}

/** Render any JSON value as readable text, guided by its response schema when there is one. */
export function format(data: unknown, schema?: Schema, opts: Partial<FormatOpts> = {}): string {
  const o = { ...DEFAULT_OPTS, ...opts };
  return new Renderer(o).value(data, norm(schema), 0).join("\n");
}

/** One-line rendering for stream events; a `type` discriminator is shown first. */
export function inline(data: unknown, opts: Partial<FormatOpts> = {}): string {
  const o = { ...DEFAULT_OPTS, ...opts };
  if (isObj(data)) {
    const entries = Object.entries(data);
    const type = entries.filter(([k]) => k === "type");
    return [...type, ...entries.filter(([k]) => k !== "type")].map(([k, v]) => `${k}=${summarize(v, k, {}, o)}`).join(" ");
  }
  return summarize(data, "", {}, o);
}

/** Plain aligned table of preformatted strings (nodes, disk). */
export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (r: string[]) =>
    r
      .map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]!)))
      .join("  ")
      .trimEnd();
  return [line(headers), ...rows.map(line)].join("\n");
}
