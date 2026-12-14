import { buildCatalog } from "./catalog.ts";
import { table } from "./format.ts";
import type { NodeInfo } from "./types.ts";

export function nodeReport(infos: NodeInfo[]) {
  const cat = buildCatalog(infos);
  const pluginsOf = (n: NodeInfo) => [...cat.entries()].filter(([, hs]) => hs.some((h) => h.node === n)).map(([m]) => m).sort();
  const data = infos.map((n) => ({ node: n.peer.name, dns: n.peer.dns, ips: n.peer.ips, self: n.peer.self, status: n.status, error: n.error, ...(n.peer.tags ? { tags: n.peer.tags } : {}), version: n.host?.version, contractHash: n.host?.contractHash, modules: pluginsOf(n) }));
  const label: Record<NodeInfo["status"], string> = { ok: "ok", offline: "offline", "no-host": "no hx host", error: "error" };
  const text = table(["NODE", "ADDRESS", "STATUS", "VERSION", "PLUGINS"], data.map((n) => [
    n.node + (n.self ? " (this)" : ""), n.ips[0] ?? n.dns, label[n.status] + (n.status === "error" ? `: ${n.error}` : ""), n.version ?? "-", n.modules.join(",") || "-",
  ]));
  return { data, text };
}
