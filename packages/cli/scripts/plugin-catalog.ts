// The official plugin catalog as data for the website and the docs, generated from the catalog compiled into hx, so
// they describe exactly the plugins of the tag they are built from. Nothing about a plugin is written by hand.
//   bun scripts/plugin-catalog.ts --json <file>        the website's catalog data
//   bun scripts/plugin-catalog.ts --write <repo root>  rewrite the generated plugin tables in the docs
//   bun scripts/plugin-catalog.ts --check <repo root>  exit 1 if a generated table differs from the catalog (deploy gate)
// A generated table sits between `<!-- generated:plugins <format> -->` and `<!-- /generated:plugins -->`.
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { officialPlugins, readOnlyPreset, type PluginCatalog } from "../src/host/plugins.ts";
import { riskOf } from "../src/plugin-list.ts";
import { NO_DEFAULTS, OFFICIAL_PLUGINS } from "../src/plugin-names.ts";

export interface CatalogItem {
  name: string;
  summary: string;
  risk: "read-only" | "mutating" | "sensitive";
  commands: string[];
  /** Served by a Linux host without a config (a macOS host serves those of them that run there). */
  defaultOn: boolean;
  /** Where a host can serve it: "Linux" for a plugin that needs systemd, /proc or sysfs, else "Linux, macOS". */
  runsOn: string;
  /** How to turn it on: "on by default", an `hx plugin enable` command, or "host config" for a plugin without defaults. */
  enable: string;
  /** Repository-relative path of its changelog. */
  changelog: string;
  /** Host-config settings: key -> meaning and default (`hx plugin show` prints the same). */
  settings: Record<string, string>;
}

export function catalog(plugins: PluginCatalog = officialPlugins, names: readonly string[] = OFFICIAL_PLUGINS): CatalogItem[] {
  // The Linux preset, whatever machine builds the docs.
  const preset = new Set<string>(readOnlyPreset(plugins, "linux"));
  return names.map((name) => {
    const plugin = plugins[name];
    if (!plugin) throw new Error(`catalog has no plugin ${name}`);
    const commands = [...new Set(plugin.procedures().map((p) => p.action))];
    const defaultOn = preset.has(name);
    const enable = defaultOn ? "on by default" : (NO_DEFAULTS as readonly string[]).includes(name) ? "host config" : `hx plugin enable ${name}`;
    return { name, summary: plugin.summary, risk: riskOf(plugin.access) as CatalogItem["risk"], commands, defaultOn,
      runsOn: plugin.linuxOnly ? "Linux" : "Linux, macOS", enable,
      changelog: `packages/cli/plugins/${name}/CHANGELOG.md`, settings: { ...plugin.settings } };
  });
}

const cell = (text: string) => text.replace(/\|/g, "\\|");
const commandsCell = (p: CatalogItem) => cell(`\`${p.name} ${p.commands.join("|")}\``);
const enableCell = (p: CatalogItem) => (p.enable.startsWith("hx ") ? `\`${p.enable}\`` : p.enable);

/** The table for one place: `reference` (the website's plugin reference) or `settings` (the configuration page). */
export function renderTable(format: string, items: CatalogItem[] = catalog()): string {
  if (format === "reference") {
    return ["| Plugin | Risk | Commands | Runs on | Enable |", "| --- | --- | --- | --- | --- |",
      ...items.map((p) => `| [\`${p.name}\`](#${p.name}) | ${p.risk} | ${commandsCell(p)} | ${p.runsOn} | ${enableCell(p)} |`)].join("\n");
  }
  if (format === "settings") {
    return ["| Plugin | Setting | Meaning |", "| --- | --- | --- |",
      ...items.flatMap((p) => Object.entries(p.settings).map(([key, meaning]) => `| \`${p.name}\` | \`${key}\` | ${cell(meaning)} |`))].join("\n");
  }
  throw new Error(`unknown plugin table format ${format}`);
}

const BLOCK = /(<!-- generated:plugins (\w+) -->\n)[\s\S]*?(\n<!-- \/generated:plugins -->)/g;
/** Files that carry generated plugin tables, relative to the public repository root. */
export const DOCS = ["site/src/content/docs/docs/plugin-reference.md", "site/src/content/docs/docs/configuration.md"];

/** `text` with every generated table re-rendered; throws if it has none. */
export function regenerate(text: string, file: string, items: CatalogItem[] = catalog()): string {
  let found = 0;
  const out = text.replace(BLOCK, (_, open: string, format: string, close: string) => { found++; return open + renderTable(format, items) + close; });
  if (!found) throw new Error(`${file} has no generated plugin table`);
  return out;
}

/** Files under `root` whose generated tables differ from the catalog. */
export function stale(root: string, items: CatalogItem[] = catalog()): string[] {
  return DOCS.filter((file) => {
    const text = readFileSync(join(root, file), "utf8");
    return regenerate(text, file, items) !== text;
  });
}

if (import.meta.main) {
  const [flag, target] = process.argv.slice(2);
  try {
    if (!target) throw new Error("usage: plugin-catalog.ts --json <file> | --write <repo root> | --check <repo root>");
    if (flag === "--json") {
      writeFileSync(resolve(target), JSON.stringify(catalog(), null, 2) + "\n");
    } else if (flag === "--write") {
      for (const file of DOCS) {
        const path = join(resolve(target), file);
        writeFileSync(path, regenerate(readFileSync(path, "utf8"), file));
      }
    } else if (flag === "--check") {
      const files = stale(resolve(target));
      for (const file of files) console.error(`plugin-catalog: ${file} differs from the plugin catalog; run plugin-catalog.ts --write`);
      if (files.length) process.exit(1);
      console.log(`plugin-catalog: ${DOCS.join(", ")} match the catalog`);
    } else throw new Error(`unknown option ${flag}`);
  } catch (e) {
    console.error(`plugin-catalog: ${(e as Error).message}`);
    process.exit(1);
  }
}
