// `hx specs --diff`: compare a node's hardware with the snapshot this device took at the previous --diff, then
// keep the new one. Snapshots hold identity and static hardware only: no serials, MACs or sensor readings.
import { join } from "node:path";
import type { Top } from "../args.ts";
import { cachedJson, publishJson, safeCacheKey } from "../cache.ts";
import { jsonValue } from "../call-result.ts";
import { SPECS_SECTIONS, type Specs, type SpecsSectionName } from "../../plugins/specs/wire.ts";
import { compareSpecs, snapshotSpecs } from "../specs-diff.ts";
import { renderSpecs, specsHasErrors, type Report } from "../specs-format.ts";
import { HxError } from "../tailnet-inventory.ts";
import type { Deps } from "../types.ts";
import { callOnce, hostsFor, selectTargets, unreachable, type Target } from "./dispatch.ts";

export const SPECS_DIFF_USAGE = "hx [@<node>|@all] specs --diff [--section <name>] [--json]";
const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;

export function snapshotFile(deps: Pick<Deps, "env" | "homedir">, node: string) {
  const state = deps.env.XDG_STATE_HOME?.startsWith("/") ? deps.env.XDG_STATE_HOME : join(deps.homedir, ".local/state");
  return join(state, "hx", "specs", `${safeCacheKey(node)}.json`);
}

const isSpecs = (value: unknown): value is Specs => {
  const s = value as Partial<Specs> | null;
  return !!s && typeof s.node === "string" && typeof s.collectedAt === "number" && !!s.sections && typeof s.sections === "object"
    && Object.values(s.sections).every((section) => Array.isArray(section?.rows) && section.rows.every((r) => !!r?.values));
};

function parseArgs(args: string[]) {
  const usage = () => new HxError(`usage: ${SPECS_DIFF_USAGE}`, 2);
  let section: SpecsSectionName | undefined;
  let diff = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--diff" && !diff) { diff = true; continue; }
    const value = arg === "--section" ? args[++i] : arg.startsWith("--section=") ? arg.slice(10) : undefined;
    if (value === undefined || section !== undefined || !(SPECS_SECTIONS as readonly string[]).includes(value)) throw usage();
    section = value as SpecsSectionName;
  }
  return { section };
}

async function compareNode({ node, op }: Target, section: SpecsSectionName | undefined, deps: Deps): Promise<Report["nodes"][number]> {
  const name = node.peer.name;
  try {
    const result = await callOnce({ node, op }, { path: op.path, query: "" }, deps);
    if (!result.ok) return { node: name, error: result.error! };
    if (!isSpecs(result.data)) return { node: name, error: "invalid hardware inventory response" };
    const current = snapshotSpecs(result.data);
    const file = snapshotFile(deps, name);
    const stored = await cachedJson(file, MAX_SNAPSHOT_BYTES);
    const baseline = isSpecs(stored) ? stored : undefined;
    const changes = compareSpecs(baseline, current).filter((c) => !section || c.section === section);
    // Only the sections shown move the baseline; a section that could not be read keeps its last snapshot.
    const seen = section ? (current.sections[section] ? { [section]: current.sections[section] } : {}) : current.sections;
    await publishJson(file, { ...current, sections: { ...baseline?.sections, ...seen } });
    return { node: name, ...(baseline ? { baselineAt: baseline.collectedAt } : {}), changes };
  } catch (e) {
    return { node: name, error: (e as Error).message };
  }
}

export async function specsDiff(top: Top, deps: Deps): Promise<number> {
  const args = top.rest.slice(top.rest[1] === "collect" ? 2 : 1);
  if (top.globals.help) {
    deps.out(`usage: ${SPECS_DIFF_USAGE}\nCompares with the snapshot of your previous --diff (kept on this device), then replaces it.\n`);
    return 0;
  }
  if (top.passthrough || top.globals.yes || top.globals.maxBytes !== undefined) throw new HxError(`usage: ${SPECS_DIFF_USAGE}`, 2);
  const { section } = parseArgs(args);
  const nodes = await hostsFor(deps, top.selector);
  const down = await unreachable(nodes, "specs", "collect", top.selector, deps);
  const targets = selectTargets(nodes, "specs", "collect", top.selector, deps, true, down);
  const report: Report = { nodes: [...await Promise.all(targets.map((t) => compareNode(t, section, deps))),
    ...down.map((d) => ({ node: d.name, error: d.error, ...(d.skipped ? { skipped: true as const } : {}) }))] };
  deps.out((top.globals.json ? jsonValue(report, deps) : renderSpecs(report)!) + "\n");
  return specsHasErrors(report) ? 1 : 0;
}
