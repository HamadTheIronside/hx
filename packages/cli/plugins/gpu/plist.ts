// A minimal XML property list reader for `ioreg -a` output, so no plutil round trip (which needs stdin) is required.
export type PlistValue = string | number | boolean | PlistValue[] | { [key: string]: PlistValue };
export type PlistDict = { [key: string]: PlistValue };

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: "\"", apos: "'" };
const decode = (s: string) => s.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (m, e: string) =>
  e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENTITIES[e] ?? m);

type Token = { tag: string; close: boolean; empty: boolean } | { text: string };

function tokens(xml: string): Token[] {
  const out: Token[] = [];
  for (const m of xml.replace(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<![^>]*>/g, "").matchAll(/<(\/)?([A-Za-z]+)[^>]*?(\/)?>|([^<]+)/g)) {
    if (m[2]) out.push({ tag: m[2], close: !!m[1], empty: !!m[3] });
    else if (m[4]!.trim()) out.push({ text: m[4]! });
  }
  return out;
}

/** The root value of an XML plist; undefined when it is not one. */
export function parsePlist(xml: string): PlistValue | undefined {
  const list = tokens(xml);
  let at = 0;
  const open = (): { tag: string; close: boolean; empty: boolean } => {
    const t = list[at++];
    if (!t || !("tag" in t)) throw new Error("expected a tag");
    return t;
  };
  const textUntil = (tag: string): string => {
    let s = "";
    for (let t = list[at++]; ; t = list[at++]) {
      if (!t) throw new Error(`unclosed ${tag}`);
      if ("text" in t) s += t.text;
      else if (t.close && t.tag === tag) return decode(s);
      else throw new Error(`unexpected ${t.tag} in ${tag}`);
    }
  };
  const value = (t = open()): PlistValue => {
    if (t.close) throw new Error(`unexpected </${t.tag}>`);
    switch (t.tag) {
      case "plist": { const v = value(); if (open().tag !== "plist") throw new Error("unclosed plist"); return v; }
      case "true": case "false": if (!t.empty && open().tag !== t.tag) throw new Error("bad boolean"); return t.tag === "true";
      case "string": case "date": return t.empty ? "" : textUntil(t.tag);
      case "data": return t.empty ? "" : textUntil(t.tag).replace(/\s+/g, "");
      case "integer": case "real": { const n = Number(textUntil(t.tag).trim()); if (Number.isNaN(n)) throw new Error("bad number"); return n; }
      case "array": {
        const items: PlistValue[] = [];
        if (t.empty) return items;
        for (let next = open(); !(next.close && next.tag === "array"); next = open()) items.push(value(next));
        return items;
      }
      case "dict": {
        const dict: PlistDict = {};
        if (t.empty) return dict;
        for (let next = open(); !(next.close && next.tag === "dict"); next = open()) {
          if (next.tag !== "key" || next.close) throw new Error("expected a key");
          const key = next.empty ? "" : textUntil("key");
          dict[key] = value();
        }
        return dict;
      }
      default: throw new Error(`unknown plist element ${t.tag}`);
    }
  };
  try {
    const root = value();
    return at === list.length ? root : undefined;
  } catch {
    return undefined;
  }
}

export const isDict = (v: PlistValue | undefined): v is PlistDict => typeof v === "object" && v !== null && !Array.isArray(v);
