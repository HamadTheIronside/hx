// Human output: golden renderings of example responses plus unit tests of every format.
// Fixtures (test/fixtures/format/<name>.json) hold an example response next to its response JSON Schema, and
// <name>.txt the rendering. Regenerate the goldens after a deliberate rendering change with
// `UPDATE_GOLDEN=1 bun test packages/cli/test/format.test.ts` and review the diff.
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eventLine, format, inline, nodeSection, table, terminalSafe, type FormatOpts } from "../src/format.ts";

const zone = process.env.TZ;
process.env.TZ = "UTC";
afterAll(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

const NOW = 1_796_943_900_000; // 2026-12-10 23:05 UTC, a few minutes after the times in the fixtures
const OPTS: FormatOpts = { width: 100, color: false, now: NOW, full: false };

const fixtures = join(import.meta.dir, "fixtures/format");
const read = (name: string) => readFileSync(join(fixtures, name), "utf8");
const fixture = (id: string) => JSON.parse(read(`${id}.json`)) as { schema: Record<string, unknown>; data: unknown };

function golden(name: string, actual: string) {
  const file = join(fixtures, `${name}.txt`);
  if (process.env.UPDATE_GOLDEN) writeFileSync(file, actual + "\n");
  expect(actual + "\n").toBe(readFileSync(file, "utf8"));
}

describe("golden output (TZ=UTC, width 100, no color)", () => {
  test("the clock is pinned", () => {
    expect(new Date(NOW).getTimezoneOffset()).toBe(0);
  });

  for (const id of ["storage.get", "hosts.get", "system.metrics", "backups.get", "security.get"]) {
    test(id, () => {
      const { schema, data } = fixture(id);
      const out = format(data, schema, OPTS);
      golden(id, out);
      // never raw JSON in the human view
      expect(out).not.toMatch(/[{}]|"\w+":|\[\s*"/);
      for (const line of out.split("\n")) expect(line.length).toBeLessThanOrEqual(OPTS.width);
    });
  }

  test("storage.get --full shows nested tables in full", () => {
    const { schema, data } = fixture("storage.get");
    const out = format(data, schema, { ...OPTS, full: true });
    golden("storage.get.full", out);
    expect(out).toContain("Vdevs (");
  });

  test("hidden series stay out of the human view and in the data", () => {
    const { schema, data } = fixture("storage.get");
    const out = format(data, schema, OPTS);
    expect(out).not.toMatch(/trend/i);
    expect((data as { pools: { trend: unknown[] }[] }).pools[0]!.trend.length).toBeGreaterThan(0);
  });
});

describe("display formats", () => {
  const f = (type: string, hint: string | undefined, v: unknown, extra: Record<string, unknown> = {}) =>
    format({ v }, { type: "object", properties: { v: { type, ...(hint ? { "x-hx-format": hint } : {}), ...extra } } }, OPTS);

  test("bytes: IEC, three significant digits", () => {
    expect(f("number", "bytes", 0)).toBe("V  0 B");
    expect(f("number", "bytes", 1023)).toBe("V  1023 B");
    expect(f("number", "bytes", 1024)).toBe("V  1.00 KiB");
    expect(f("number", "bytes", 7_992_020_000_000)).toBe("V  7.27 TiB");
    expect(f("number", "bytes", 1024 * 1024 * 1023.9)).toBe("V  1.00 GiB");
    expect(f("number", "bytes", -2048)).toBe("V  -2.00 KiB");
  });
  test("bytes-per-sec, percent, celsius", () => {
    expect(f("number", "bytes-per-sec", 6506)).toBe("V  6.35 KiB/s");
    expect(f("number", "percent", 33.8)).toBe("V  33.8 %");
    expect(f("number", "percent", 100)).toBe("V  100 %");
    expect(f("number", "celsius", 49)).toBe("V  49 °C");
    expect(f("number", "celsius", 48.25)).toBe("V  48.3 °C");
  });
  test("epoch-ms / epoch-s: local time with zone and relative", () => {
    expect(f("number", "epoch-ms", NOW - 3 * 3600_000)).toBe("V  2026-12-10 20:05 UTC (3 h ago)");
    expect(f("number", "epoch-s", (NOW + 2 * 86400_000) / 1000)).toBe("V  2026-12-12 23:05 UTC (in 2 d)");
    expect(f("number", "epoch-ms", NOW - 20_000)).toContain("(just now)");
    expect(f("number", "epoch-ms", NOW - 5 * 60_000)).toContain("(5 min ago)");
  });
  test("duration-ms / duration-s: the two largest units", () => {
    expect(f("number", "duration-ms", 250)).toBe("V  250 ms");
    expect(f("number", "duration-ms", 58_614_211)).toBe("V  16 h 16 min");
    expect(f("number", "duration-s", 294_287)).toBe("V  3 d 9 h");
    expect(f("number", "duration-s", 65)).toBe("V  1 min 5 s");
    expect(f("number", "duration-s", 0)).toBe("V  0 s");
  });
  test("a hint on a nullable field and on an array applies to the values", () => {
    expect(f("number", undefined, null, { type: ["number", "null"], "x-hx-format": "bytes" })).toBe("(empty)");
    expect(f("number", undefined, 2048, { type: ["number", "null"], "x-hx-format": "bytes" })).toBe("V  2.00 KiB");
    const s = { type: "object", properties: { v: { anyOf: [{ type: "number" }, { type: "null" }], "x-hx-format": "percent" } } };
    expect(format({ v: 5 }, s, OPTS)).toBe("V  5 %");
    expect(format({ v: [1.5, 2] }, { type: "object", properties: { v: { type: "array", items: { type: "number" }, "x-hx-format": "percent" } } }, OPTS)).toBe("V  1.5 %, 2 %");
  });
  test("hidden omits the field, booleans are yes/no, null is -", () => {
    const s = { type: "object", properties: { a: { type: "array", items: { type: "number" }, "x-hx-format": "hidden" }, b: { type: "boolean" }, c: { type: ["string", "null"] }, d: { type: "string" } } };
    expect(format({ a: [1, 2], b: true, c: null, d: "x" }, s, OPTS)).toBe("B  yes\nD  x");
  });
  test("heuristics without any schema: Bytes, Pct, At, TempC, Ms, Seconds, ISO strings", () => {
    const out = format({ usedBytes: 2048, capacityPct: 12.34, createdAt: NOW - 3600_000, tempC: 49, ageMs: 90_000, uptimeSeconds: 3700, ts: "2026-12-10T21:05:00.000Z", count: 12.5, ok: false }, undefined, OPTS);
    expect(out).toBe(
      ["Used        2.00 KiB", "Capacity    12.3 %", "Created at  2026-12-10 22:05 UTC (1 h ago)", "Temp        49 °C", "Age         1 min 30 s", "Uptime      1 h 1 min", "Ts          2026-12-10 21:05 UTC (2 h ago)", "Count       12.5", "Ok          no"].join("\n"),
    );
  });
});

describe("structure", () => {
  test("objects: aligned scalars first, nested objects as indented sections, small flat ones inline", () => {
    const out = format({ node: "n1", errors: { read: 0, write: 1 }, cpu: { usage: 1, load: 2, temp: 3, fan: 4, rpm: 5 }, name: "x" }, undefined, OPTS);
    expect(out).toBe(["Node    n1", "Errors  read 0, write 1", "Name    x", "", "Cpu", "  Usage  1", "  Load   2", "  Temp   3", "  Fan    4", "  Rpm    5"].join("\n"));
  });
  test("arrays of flat objects are tables; empty things say so; {ok:true} is `ok`", () => {
    expect(format([{ name: "sshd", state: "running" }, { name: "caddy", state: "failed" }])).toBe("NAME   STATE\nsshd   running\ncaddy  failed");
    expect(format([])).toBe("(none)");
    expect(format({})).toBe("(empty)");
    expect(format({ ok: true })).toBe("ok");
    expect(format(["a", 2, null])).toBe("a\n2\n-");
  });
  test("nested values in rows are summarized: x-hx-summary key fields, else a count; never JSON", () => {
    const schema = {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          vdevs: { type: "array", items: { type: "object", properties: { id: { type: "string" }, state: { type: "string" } } }, "x-hx-summary": ["id", "state"] },
          issues: { type: "array", items: { type: "object", properties: { text: { type: "string" } } } },
          scan: { type: "object", properties: { state: { type: "string" }, lastEndAt: { type: ["number", "null"] } } },
        },
      },
    };
    const rows = [{ name: "data", vdevs: [{ id: "sda", state: "ONLINE" }, { id: "sdb", state: "ONLINE" }], issues: [{ text: "a" }, { text: "b" }], scan: { state: "FINISHED", lastEndAt: NOW - 86400_000 } }];
    const out = format(rows, schema, { ...OPTS, width: 200 });
    expect(out.split("\n")[1]).toBe("data  sda ONLINE, sdb ONLINE  2 items  state FINISHED, last end at 2026-12-09 23:05 UTC");
    expect(format(rows, schema, { ...OPTS, width: 200 })).not.toMatch(/[{}[\]"]/);
  });
  test("a table wider than the terminal: columns narrowed; cards for few rows with nested detail; columns left out as a last resort", () => {
    const row = (i: number) => ({ id: `row-${i}`, description: "a fairly long description that will not fit next to the other columns", state: "up", count: i });
    const narrowed = format([row(1), row(2)], undefined, { ...OPTS, width: 60 });
    expect(narrowed.split("\n")[1]).toBe("row-1  a fairly long description that will no…  up         1");
    const withNested = [{ ...row(1), items: [{ a: 1 }, { a: 2 }] }, { ...row(2), items: [] }];
    const cards = format(withNested, undefined, { ...OPTS, width: 60 });
    expect(cards.split("\n").slice(0, 3)).toEqual(["row-1", "  Description  a fairly long description that will not fit", "               next to the other columns"]);
    expect(cards).toContain("Items (2)");
    const many = format(Array.from({ length: 8 }, (_, i) => row(i)), undefined, { ...OPTS, width: 30 });
    for (const line of many.split("\n").filter((l) => !l.startsWith("("))) expect(line.length).toBeLessThanOrEqual(30);
    expect(many).toContain("not shown at this width");
    expect(many).toContain("ID");
  });
  test("nested tables show every row unless huge; hidden columns never appear", () => {
    const out = format({ items: [{ a: 1, series: [1, 2] }, { a: 2, series: [3] }] }, { type: "object", properties: { items: { type: "array", items: { type: "object", properties: { a: { type: "number" }, series: { type: "array", items: { type: "number" }, "x-hx-format": "hidden" } } } } } }, OPTS);
    expect(out).toBe("Items (2)\n  A\n  1\n  2");
  });
  test("record-like objects keep their data keys as written", () => {
    const schema = { allOf: [{ type: "object", propertyNames: { type: "string" }, additionalProperties: { type: "object", additionalProperties: {} } }, { type: "object", properties: { __set: { type: "object" } } }] };
    expect(format({ weather_widget: { someKey: 1 } }, schema, OPTS)).toBe("weather_widget  someKey 1");
  });
  test("long text wraps under its label instead of being cut", () => {
    const out = format({ note: "word ".repeat(30).trim() }, undefined, { ...OPTS, width: 40 });
    const lines = out.split("\n");
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.every((l) => l.length <= 40)).toBe(true);
    expect(lines[1]!.startsWith("      ")).toBe(true);
  });
});

describe("stream events", () => {
  test("one line, `type` first, nested values summarized, no JSON", () => {
    expect(inline({ line: "x", type: "log", n: 2 })).toBe("type=log line=x n=2");
    expect(inline({ at: NOW - 60_000, bytes: 2048, tags: ["a", "b"], who: { name: "me" }, deep: { a: [1], b: { c: 1 } } })).toBe("at=2026-12-10 23:04 UTC bytes=2.00 KiB tags=a, b who=name me deep=2 fields");
    expect(inline("raw")).toBe("raw");
  });
  test("the event schema supplies hints and hides fields", () => {
    const schema = { type: "object", properties: { used: { type: "number", "x-hx-format": "bytes" }, series: { type: "array", "x-hx-format": "hidden" } } };
    expect(inline({ used: 2048, series: [1] }, OPTS, schema)).toBe("used=2.00 KiB");
  });
  test("a journal-like event is one line: time with seconds, unit, priority label, message", () => {
    const row = { timestamp: "2026-12-10T23:04:05.123Z", unit: "web.service", priority: 4, message: "upstream timed out" };
    expect(eventLine(row, undefined, OPTS)).toBe("2026-12-10 23:04:05 UTC web.service warning upstream timed out");
    expect(eventLine({ ...row, priority: 3 }, undefined, { ...OPTS, color: true })).toBe("2026-12-10 23:04:05 UTC web.service \x1b[31merr\x1b[0m upstream timed out");
    expect(eventLine({ ...row, unit: "", priority: null }, undefined, OPTS)).toBe("2026-12-10 23:04:05 UTC upstream timed out");
    expect(eventLine({ at: NOW - 5_000, level: "info", msg: "tick", n: 2 }, undefined, OPTS)).toBe("2026-12-10 23:04:55 UTC info tick (n=2)");
  });
  test("other events are key=value pairs; host text cannot inject escape sequences or lines", () => {
    expect(eventLine({ degrees: 21 }, undefined, OPTS)).toBe("degrees=21");
    expect(eventLine({ unit: "x", priority: 6, message: "a\x1b[2Jb\nforged" }, undefined, OPTS)).toBe("x info a\\u001b[2Jb\\nforged");
    expect(eventLine("plain \x07text", undefined, OPTS)).toBe("plain \\u0007text");
    expect(terminalSafe("ok\u202e")).toBe("ok\\u202e");
  });
});

describe("tables for commands and fan-out sections", () => {
  test("table(): unchanged without options; bold headers with color; right-aligned and fixed columns; cut to width", () => {
    expect(table(["A", "BB"], [["x", "1"], ["yyy", "22"]])).toBe("A    BB\nx    1\nyyy  22");
    expect(table(["A", "N"], [["x", "1"], ["yyy", "22"]], { right: [1] })).toBe("A     N\nx     1\nyyy  22");
    expect(table(["A"], [["x"]], { color: true })).toBe("\x1b[1mA\x1b[0m\nx");
    const rows = [["disk", "2026.12.14-abcdef0", "a very long summary that will never fit in a narrow terminal"]];
    const cut = table(["PLUGIN", "VERSION", "SUMMARY"], rows, { width: 50, fixed: [0, 1] });
    for (const line of cut.split("\n")) expect(line.length).toBeLessThanOrEqual(50);
    expect(cut.split("\n")[1]).toBe("disk    2026.12.14-abcdef0  a very long summary t…");
  });
  test("tables: numbers right-aligned, empty strings read as -, --full turns a too-wide table into cards instead of cutting", () => {
    expect(format([{ name: "a", size: 1 }, { name: "b", size: 100 }])).toBe("NAME  SIZE\na        1\nb      100");
    expect(format([{ name: "a", note: "" }, { name: "b", note: "x" }])).toBe("NAME  NOTE\na     -\nb     x");
    const rows = Array.from({ length: 8 }, (_, i) => ({ id: `row-${i}`, description: "a fairly long description that will not fit next to the other columns" }));
    const full = format(rows, undefined, { ...OPTS, width: 40, full: true });
    expect(full).not.toContain("…");
    expect(full.split("\n").slice(0, 2)).toEqual(["row-0", "  Description  a fairly long description"]);
  });
  test("nodeSection: @node header with an indented body; errors on one marked line, extra lines indented", () => {
    expect(nodeSection("lab", { ok: true, body: "Degrees  21\n\nX" }, { color: false })).toBe("@lab\n  Degrees  21\n\n  X");
    expect(nodeSection("shed", { ok: false, error: "beds are full (HTTP 409)\nhint: wait" }, { color: false })).toBe("@shed  error: beds are full (HTTP 409)\n  hint: wait");
    expect(nodeSection("shed", { ok: false, error: "x" }, { color: true })).toBe("\x1b[1m@shed\x1b[0m  \x1b[31merror:\x1b[0m x");
  });
});
