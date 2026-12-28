// Fail if a private value from a site.json appears anywhere in this repository. Public CI has no site.json,
// so the maintainer runs it before pushing, and publish-release.ts runs it when HX_LEAK_SCAN_SITE is set.
//   bun scripts/leak-scan.ts --site <site.json> [--root <dir, default the repository root>]
// The denylist is every value in the site.json: strings of 4+ characters and long numbers. Hits are reported
// by file, line and site.json key path only, never the value.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

interface Needle { needle: string; key: string }
export function denylist(site: unknown, allowed: ReadonlySet<string> = ALLOWED): Needle[] {
  const needles: Needle[] = [];
  const add = (value: string, key: string) => {
    const needle = value.toLowerCase();
    if (needle.length >= 4 && !allowed.has(needle)) needles.push({ needle, key });
  };
  const walk = (value: unknown, key: string) => {
    if (typeof value === "string") {
      add(value, key);
      // The local part of an address names a person on its own.
      const at = value.indexOf("@");
      if (at > 0 && !value.includes(" ")) add(value.slice(0, at), key);
      // So does each item of a list value (unit lists, aliases).
      if (value.includes(",") && !value.includes(" ")) for (const item of value.split(",")) add(item, key);
    } else if (typeof value === "number" && Math.abs(value) >= 100000) add(String(value), key);
    else if (Array.isArray(value)) value.forEach((item, i) => walk(item, `${key}[${i}]`));
    else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) walk(v, key ? `${key}.${k}` : k);
  };
  walk(site, "");
  return needles;
}

/** Generic words and the public owner handle that a site.json also happens to contain. */
const ALLOWED: ReadonlySet<string> = new Set(["allow", "disabled", "server", "root", "pocket", "nextcloud", "hermes", "openchamber", "publish_dns",
  "true", "false", "none", "main", "default", "user", "admin", "home", "data", "http", "https", "homelab", "hamadtheironside",
  "sata", "nvme", "tailscaled.service", "hx-host.service", "ubuntu", "debian", "fedora", "nixos"]);
/** Public spellings of the owner handle and of the name hx stands for, removed from a line before it is matched. */
const PUBLIC_IDENTITY = /hamadtheironside|31456990\+hamadtheironside@users\.noreply\.github\.com|hamad's executor/gi;
const SKIP_DIRS = new Set([".git", "node_modules", "dist", ".astro"]);
const SKIP_FILES = /(?:^|\/)(?:package-lock\.json|bun\.lockb?)$|\.(?:png|jpe?g|gif|ico|woff2?)$/;

export function scan(root: string, site: unknown): { file: string; line: number; key: string }[] {
  const needles = denylist(site);
  const hits: { file: string; line: number; key: string }[] = [];
  const visit = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      // A linked worktree has a .git file (its gitdir path), not a directory.
      if (SKIP_DIRS.has(name)) continue;
      if (statSync(path).isDirectory()) { visit(path); continue; }
      const file = relative(root, path);
      if (SKIP_FILES.test(file)) continue;
      readFileSync(path, "utf8").split("\n").forEach((text, i) => {
        // A license names its copyright holder on purpose.
        if (/(?:^|\/)LICENSE$/.test(file) && /^Copyright \(c\) \d{4} /.test(text)) return;
        const line = text.toLowerCase().replace(PUBLIC_IDENTITY, "");
        for (const { needle, key } of needles) if (line.includes(needle)) hits.push({ file, line: i + 1, key });
      });
    }
  };
  visit(root);
  return hits;
}

/** Scan `root` against the site.json at `sitePath`, print the result and return whether it is clean. */
export function leakScan(sitePath: string, root = resolve(import.meta.dir, "../../..")): boolean {
  let site: unknown;
  // A parse error quotes the file, so it is not passed on.
  try { site = JSON.parse(readFileSync(sitePath, "utf8")); } catch { throw new Error("cannot read the site.json as JSON"); }
  const hits = scan(root, site);
  for (const hit of hits) console.error(`leak: ${hit.file}:${hit.line} matches site.json ${hit.key}`);
  console.log(hits.length ? `leak scan: ${hits.length} hit(s)` : "leak scan: clean");
  return !hits.length;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const opt = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
  const site = opt("site");
  try {
    if (!site) throw new Error("usage: leak-scan.ts --site <site.json> [--root <dir>]");
    const root = opt("root");
    process.exit(leakScan(resolve(site), root ? resolve(root) : undefined) ? 0 : 1);
  } catch (e) {
    console.error(`leak-scan: ${(e as Error).message}`);
    process.exit(1);
  }
}
