// `hx health`: one verdict over every node that serves the health plugin and over this device's own setup
// (./doctor.ts). Each node's checks are run once; a node that served them before and cannot answer now counts
// against the verdict, a node that never did is only listed.
import type { Top } from "../args.ts";
import { jsonValue } from "../call-result.ts";
import { cachedCommands } from "../command-cache.ts";
import { discoverWithInventory } from "../discovery.ts";
import { table, terminalSafe } from "../format.ts";
import { HxError, namedPeers, type TailscaleState } from "../tailnet-inventory.ts";
import type { Deps, NodeInfo } from "../types.ts";
import { callOnce, formatOptions, operationsOf } from "./dispatch.ts";
import { deviceChecks, type DeviceCheck } from "./doctor.ts";

export const HEALTH_USAGE = "hx [@all] health [--json]";
/** A node that has not answered by now is reported as unknown. */
export const HEALTH_TIMEOUT_MS = 20_000;

type Verdict = "ok" | "warn" | "fail";
interface Problem { check: string; status: string; detail: string }
export interface NodeHealth {
  node: string;
  /** `unknown`: it serves health but did not answer. `skipped`: it does not serve health. */
  status: Verdict | "unknown" | "skipped";
  problems: Problem[];
  detail?: string;
}

const RANK = { skipped: 0, ok: 0, unknown: 1, warn: 1, fail: 2 } as const;
const VERDICT = ["ok", "warn", "fail"] as const;

/** The node's `{ status, checks }`, or undefined when it is not one. */
function view(data: unknown): { status: Verdict; problems: Problem[] } | undefined {
  const d = data as { status?: unknown; checks?: unknown } | null;
  if (!d || !VERDICT.includes(d.status as Verdict) || !Array.isArray(d.checks)) return undefined;
  const problems = d.checks.flatMap((c: unknown) => {
    const row = c as Partial<Problem> | null;
    return row && typeof row.check === "string" && typeof row.status === "string" && row.status !== "ok"
      ? [{ check: row.check, status: row.status, detail: typeof row.detail === "string" ? row.detail : "" }] : [];
  });
  return { status: d.status as Verdict, problems };
}

async function nodeHealth(info: NodeInfo, known: boolean, deps: Deps): Promise<NodeHealth> {
  const node = info.peer.name;
  const row = (status: NodeHealth["status"], detail?: string, problems: Problem[] = []): NodeHealth => ({ node, status, problems, ...(detail ? { detail } : {}) });
  const op = operationsOf(info).find((o) => o.module === "health" && o.action === "check" && o.readOnly && !o.stream);
  if (op && info.baseUrl) {
    try {
      const result = await callOnce({ node: info, op }, { path: op.path, query: "" },
        { ...deps, signal: AbortSignal.any([deps.signal, deps.timeoutSignal(HEALTH_TIMEOUT_MS)]) });
      if (!result.ok) return row("unknown", result.error);
      const health = view(result.data);
      return health ? row(health.status, undefined, health.problems) : row("unknown", "invalid health response");
    } catch (e) {
      return row("unknown", (e as Error).message);
    }
  }
  if (info.status === "ok") return row("skipped", "no health plugin");
  const why = info.status === "offline" ? "offline" : info.status === "no-host" ? "no hx host" : info.error ?? "unreachable";
  return row(known || info.status === "error" ? "unknown" : "skipped", why);
}

/** One line per check, each problem followed by the lines that fix it. */
function deviceSection(checks: DeviceCheck[]): string {
  const line = (text: string) => terminalSafe(text).replace(/\s+/g, " ");
  return ["This device:", ...checks.flatMap((c) => [`  ${c.check.padEnd(14)}  ${c.status.padEnd(4)}  ${line(c.detail)}`,
    ...c.fix.map((fix) => `${" ".repeat(24)}fix: ${line(fix)}`)])].join("\n");
}

export async function healthRollup(top: Top, deps: Deps): Promise<number> {
  if (top.globals.help) {
    deps.out(`usage: ${HEALTH_USAGE}\nOne verdict over every node serving the health plugin and this device's setup (Tailscale, host config, plugins,\n` +
      `update channel, permissions), with a fix line for each problem; exit 0 ok, 1 warn, 2 fail. One node's checks: hx @<node> health check\n`);
    return 0;
  }
  if (top.passthrough || top.globals.yes || top.globals.maxBytes !== undefined) throw new HxError(`usage: ${HEALTH_USAGE}`, 2);
  let infos: NodeInfo[] = [];
  let tailscale: TailscaleState | { error: string };
  try { ({ nodes: infos, inventory: tailscale } = await discoverWithInventory(deps, top.selector, true)); }
  catch (e) {
    // A selector that matches nothing (code 2) is a usage error, not a broken Tailscale.
    if (!(e instanceof HxError) || e.code === 2) throw e;
    tailscale = { error: e.message };
  }
  const named = new Set(namedPeers(infos, top.selector, (n) => n.peer));
  const cached = await cachedCommands(deps, infos.map((n) => n.peer)).catch(() => []);
  const served = new Set(cached.filter(({ data }) => data?.modules.includes("health")).map(({ peer }) => peer.name));
  const nodes = await Promise.all(infos.map((info) => nodeHealth(info, served.has(info.peer.name) || named.has(info), deps)));
  const checked = nodes.filter((n) => n.status !== "skipped");
  const device = await deviceChecks({ tailscale, nodes: infos, healthServed: checked.length > 0 }, deps);
  const rank = Math.max(...checked.map((n) => RANK[n.status]), ...device.map((c) => RANK[c.status]));
  const status = VERDICT[rank]!;
  if (top.globals.json) {
    deps.out(jsonValue({ status, checkedAt: deps.now(), device, nodes }, deps) + "\n");
    return rank;
  }
  const opts = formatOptions(deps, top.globals.full);
  const rows = nodes.map((n) => [n.node, n.status, terminalSafe([...n.problems.map((p) => `${p.check}: ${p.detail}`), ...(n.detail ? [n.detail] : [])].join("; ").replace(/\s+/g, " ")) || "-"]);
  deps.out(`Health: ${status} (${checked.length} of ${nodes.length} nodes checked)\n` +
    (rows.length ? table(["NODE", "STATUS", "DETAIL"], rows, { color: opts.color, ...(deps.tty.stdout && !top.globals.full ? { width: opts.width } : {}), fixed: [0, 1] }) + "\n" : "") +
    `\n${deviceSection(device)}\n`);
  return rank;
}
