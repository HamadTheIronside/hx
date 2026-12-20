// One definition for disk and wire: the index is parsed with these strictly, and the host's request and response
// schemas are generated from them. `zod/mini` keeps the cost of loading the plugin catalog small.
import * as z from "zod/mini";

export const LIMITS = {
  /** Largest text kept as a text item (bytes of UTF-8). Longer text is sent as a file, so nothing is refused. */
  text: 256 * 1024,
  title: 200,
  snippet: 160,
  /** Characters an ID prefix needs. */
  prefix: 4,
  /** Items in one `list` page unless the caller asks otherwise. */
  page: 50,
  /** Uploads received at once; others are told to retry and the client does. */
  uploads: 4,
} as const;

const meta = <T extends z.core.$ZodType>(schema: T, data: Record<string, unknown>): T => {
  z.globalRegistry.add(schema, data);
  return schema;
};
const matching = (pattern: RegExp) => z.string().check(z.regex(pattern));
const count = () => z.int().check(z.nonnegative());
const time = () => meta(count(), { "x-hx-format": "epoch-ms" });
const size = () => meta(count(), { "x-hx-format": "bytes" });
const hidden = () => meta(z.string(), { "x-hx-format": "hidden" });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A full ID as a caller may write it (Swift's `UUID()` is upper case); stored lower case. */
export const UUID_INPUT = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
export const SHA256 = /^[0-9a-f]{64}$/;
/** A stored file: one name directly inside `items/`. */
const BLOB = /^items\/(?!\.\.?$)[^/\\\p{Cc}]+$/u;
const KIND = ["text", "file"] as const;

const createdBy = z.strictObject({ node: z.string(), login: z.optional(z.string()) });

const fields = {
  id: matching(UUID),
  kind: z.enum(KIND),
  title: z.string(),
  snippet: z.nullable(z.string()),
  size: size(),
  createdAt: time(),
  createdBy: meta(createdBy, { "x-hx-summary": ["node"] }),
  filename: z.string(),
  mime: z.string(),
  sha256: matching(SHA256),
};

export const Item = z.strictObject({ ...fields, blob: matching(BLOB) });
export type Item = z.infer<typeof Item>;

const unique = (values: string[]) => new Set(values).size === values.length;
export const Index = z.strictObject({
  version: z.literal(1),
  revision: count(),
  items: z.array(Item).check(z.refine(items => unique(items.map(i => i.id)) && unique(items.map(i => i.blob)), "repeated id or file")),
});
export type Index = z.infer<typeof Index>;

/** What the host remembers of an unfinished upload. */
export const Upload = z.strictObject({
  id: matching(UUID), size: count(), sha256: matching(SHA256), filename: z.string(), title: z.string(), createdBy,
});
export type Upload = z.infer<typeof Upload>;

/** A JSON Schema for the host documents: what callers may rely on, open to fields added later. */
export function wire(schema: z.core.$ZodType): Record<string, unknown> {
  const { $schema: _, ...out } = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  return out;
}

/** An item as callers see it: everything but where the host keeps the file. */
export const Shown = z.object({ ...fields });
export type Shown = z.infer<typeof Shown>;
export const Detail = z.object({ ...fields, text: z.optional(meta(z.string(), { "x-hx-format": "text" })) });
export const Listed = z.object({
  items: z.array(z.object({ ...fields, filename: hidden(), mime: hidden(), sha256: meta(matching(SHA256), { "x-hx-format": "hidden" }) })),
  nextCursor: z.optional(z.string()),
});
export const Cleared = z.object({ removed: count() });

const idInput = (description: string) => meta(matching(UUID_INPUT), { description });
export const AddBody = z.strictObject({
  id: z.optional(meta(idInput("Sender-made UUID; repeating the call with it never adds a second item"), { "x-hx-uuid": true })),
  text: meta(z.string(), { description: "The text or link to keep; - reads stdin", "x-hx-stdin": true,
    "x-hx-upload-over": { bytes: LIMITS.text, action: "upload", name: "text.txt" } }),
  title: z.optional(meta(z.string(), { description: "A name for it (default: its first line)" })),
});
export const RemoveBody = z.strictObject({
  id: meta(z.string(), { description: "Item UUID or a unique prefix of at least 4 characters" }),
  confirm: z.optional(z.boolean()),
});
export const ClearBody = z.strictObject({
  all: z.optional(meta(z.boolean(), { description: "Remove every item" })),
  olderThan: z.optional(meta(matching(/^[1-9]\d*[smhdw]$/), { description: "Remove items older than this, such as 30d or 12h" })),
  confirm: z.optional(z.boolean()),
});
