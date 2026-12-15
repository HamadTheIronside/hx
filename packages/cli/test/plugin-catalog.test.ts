// The website and docs describe plugins from the compiled catalog; a hand-edited table fails the gate.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { catalog, DOCS, regenerate, renderTable, stale } from "../scripts/plugin-catalog.ts";
import { officialPlugins, readOnlyPreset } from "../src/host/plugins.ts";
import { NO_DEFAULTS, OFFICIAL_PLUGINS } from "../src/plugin-names.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test("the catalog data has every official plugin, with risk, commands and how to enable it from the compiled catalog", () => {
  const items = catalog();
  expect(items.map((p) => p.name)).toEqual([...OFFICIAL_PLUGINS]);
  for (const p of items) {
    const plugin = officialPlugins[p.name as keyof typeof officialPlugins];
    expect(p.summary).toBe(plugin.summary);
    expect(p.risk).toBe(plugin.access === "read" ? "read-only" : plugin.access === "write" ? "mutating" : "sensitive");
    expect(p.commands.length).toBeGreaterThan(0);
    expect(p.defaultOn).toBe(readOnlyPreset(undefined, "linux").includes(p.name as never));
    expect(p.runsOn).toBe(plugin.linuxOnly ? "Linux" : "Linux, macOS");
    expect(p.settings).toEqual({ ...plugin.settings });
    expect(p.enable).toBe(p.defaultOn ? "on by default" : (NO_DEFAULTS as readonly string[]).includes(p.name) ? "host config" : `hx plugin enable ${p.name}`);
  }
});

test("generated tables are re-rendered in place and anything else is kept", () => {
  const items = catalog().slice(0, 2);
  const text = "# Title\n\n<!-- generated:plugins reference -->\n| stale |\n<!-- /generated:plugins -->\n\nAfter.\n";
  const out = regenerate(text, "plugin-reference.md", items);
  expect(out).toBe(`# Title\n\n<!-- generated:plugins reference -->\n${renderTable("reference", items)}\n<!-- /generated:plugins -->\n\nAfter.\n`);
  expect(regenerate(out, "plugin-reference.md", items)).toBe(out);
  expect(renderTable("reference", items)).toContain("| [`disk`](#disk) | read-only | `disk usage` | Linux, macOS | on by default |");
  expect(renderTable("reference", items)).toContain("| [`specs`](#specs) | read-only | `specs collect` | Linux, macOS | on by default |");
  expect(() => regenerate("no table\n", "plugin-reference.md", items)).toThrow("no generated plugin table");
  expect(() => renderTable("readme", items)).toThrow("unknown plugin table format");
  const settings = renderTable("settings");
  expect(settings).toContain("| `svc` | `units` | units start, stop and restart may change");
  expect(settings).not.toContain("| `disk` |");
});

test("the gate names every doc whose table differs from the catalog", () => {
  const root = mkdtempSync(join(tmpdir(), "hx-catalog-"));
  dirs.push(root);
  const fresh = (format: string) => `<!-- generated:plugins ${format} -->\n${renderTable(format)}\n<!-- /generated:plugins -->\n`;
  for (const [file, format] of [[DOCS[0]!, "reference"], [DOCS[1]!, "settings"]] as const) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), fresh(format));
  }
  expect(stale(root)).toEqual([]);
  writeFileSync(join(root, DOCS[0]!), fresh("reference").replace("| read-only |", "| mutating |"));
  expect(stale(root)).toEqual([DOCS[0]!]);
});
