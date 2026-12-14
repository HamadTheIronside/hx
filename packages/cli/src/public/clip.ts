// Cut a result to a byte budget without breaking its JSON: long strings and arrays keep their start,
// and object members share the budget, so one large member (or node) cannot starve the rest.
export const DEFAULT_MAX_BYTES = 256 * 1024;
export const MAX_BYTES_SCHEMA = { type: "integer", minimum: 1024, maximum: 1024 * 1024,
  description: `Largest result in bytes (default ${DEFAULT_MAX_BYTES}). A larger one comes back cut, as {truncated, total_bytes, cuts, data}.` };

interface Cut { path: string; kept: number; of: number }
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "null");

function head(text: string, budget: number): string {
  let end = Math.max(0, Math.min(text.length, budget - 2));
  while (end && size(text.slice(0, end)) > budget) end = Math.floor(end * 0.9);
  // Never split a surrogate pair.
  if ((text.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--;
  return text.slice(0, end);
}

function fit(value: unknown, budget: number, path: string, cuts: Cut[]): unknown {
  if (size(value) <= budget) return value;
  if (typeof value === "string") {
    const kept = head(value, budget);
    cuts.push({ path, kept: kept.length, of: value.length });
    return kept;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    let left = budget - 2;
    for (const item of value) {
      const bytes = size(item) + 1;
      if (bytes > left) break;
      out.push(item);
      left -= bytes;
    }
    // An oversized first item is cut itself, so the array still shows its shape.
    if (!out.length && value.length) out.push(fit(value[0], left, `${path}[0]`, cuts));
    if (out.length < value.length) cuts.push({ path, kept: out.length, of: value.length });
    return out;
  }
  if (value === null || typeof value !== "object") return value;
  const members = Object.entries(value).map(([key, member], at) => ({ key, member, at, bytes: size(member) }));
  let left = members.reduce((rest, m) => rest - size(m.key) - 2, budget - 2);
  const out = new Array<[string, unknown]>(members.length);
  // Smallest first: what a small member leaves unused goes to the larger ones.
  [...members].sort((a, b) => a.bytes - b.bytes).forEach((m, done) => {
    const kept = fit(m.member, Math.floor(left / (members.length - done)), `${path}.${m.key}`, cuts);
    out[m.at] = [m.key, kept];
    left -= size(kept);
  });
  return Object.fromEntries(out);
}

/** `value` and its text, both at most `max` bytes as JSON (plain text stays plain text). */
export function clip(value: unknown, max: number): { value: unknown; text: string } {
  if (typeof value === "string") {
    const total = Buffer.byteLength(value);
    if (total <= max) return { value, text: value };
    const kept = head(value, max - 128);
    const text = `${kept}\n[${total - Buffer.byteLength(kept)} bytes omitted; max_bytes goes up to ${MAX_BYTES_SCHEMA.maximum}]`;
    return { value: text, text };
  }
  const pretty = JSON.stringify(value, null, 2) ?? "null";
  if (Buffer.byteLength(pretty) <= max) return { value, text: pretty };
  const total = size(value);
  if (total <= max) return { value, text: JSON.stringify(value) };
  const cuts: Cut[] = [];
  const data = fit(value, max - Math.min(max / 4, 4096), "$", cuts);
  const out = { truncated: true, total_bytes: total, cuts: [] as Cut[], data: data as unknown };
  // Outermost cuts first; the list stops where the budget does.
  for (const cut of cuts.reverse()) {
    out.cuts.push(cut);
    if (size(out) > max) { out.cuts.pop(); break; }
  }
  if (size(out) > max) out.data = null;
  return { value: out, text: JSON.stringify(out) };
}
