// Public shell completion: the public command table plus cached peers and modules. Never touches the network.
import { parseTop } from "../args.ts";
import { cachedCommands, cachedPeers } from "../command-cache.ts";
import { generateCompletion } from "../completion-stubs.ts";
import { selectPeer } from "../tailnet-inventory.ts";
import type { Deps } from "../types.ts";

export const SHELL_NAMES = ["bash", "zsh", "fish"];
export const completionScript = generateCompletion;

export interface CompletionTable {
  /** Commands valid without a selector, and after @node. */
  local: string[];
  selected: string[];
}

export async function complete(argv: string[], deps: Deps, table: CompletionTable): Promise<number> {
  const [shell, cursor, delimiter, ...words] = argv;
  if (!shell || !SHELL_NAMES.includes(shell) || !cursor || !/^\d+$/.test(cursor) || delimiter !== "--") return 2;
  const index = Number(cursor);
  if (index < 1 || index > words.length) return 0;
  const previous = words.slice(1, index);
  if (previous.includes("--")) return 0;
  let current = words[index] ?? "";
  // Bash splits "@" off as its own word; rejoin it and emit candidates without the "@" bash already shows.
  let bashAt = false;
  if (shell === "bash") {
    const at = previous.indexOf("@");
    if (at === previous.length - 1 && at === 0) { previous.pop(); current = "@" + current; bashAt = true; }
    else if (at === 0 && previous[1]) previous.splice(0, 2, "@" + previous[1]);
  }
  const top = parseTop(previous);
  const [first, ...more] = top.rest;
  const peers = await cachedPeers(deps).catch(() => []);
  const names = peers.map((p) => p.name);
  let candidates: string[] = [];
  if (first === undefined) {
    if (current.startsWith("@") && !top.selector) candidates = [...names, "all"].map((n) => "@" + n);
    else {
      let selected = peers;
      if (top.selector && top.selector !== "all") {
        try { selected = [selectPeer(peers, top.selector, (p) => p)]; } catch { selected = []; }
      }
      const modules = (await cachedCommands(deps, selected).catch(() => [])).flatMap(({ data }) => data?.modules ?? []);
      candidates = [...(top.selector ? table.selected : table.local), ...new Set(modules)];
    }
  } else if (more.length === 0 && first === "completion") candidates = SHELL_NAMES;
  else if (more.length === 0 && first === "help") candidates = table.local;
  else if (more.length === 0 && first === "ssh" && !top.selector) candidates = names;
  else if ((first === "cp" || first === "sync") && current.startsWith("@")) candidates = names.map((n) => `@${n}:`);
  const out = candidates.filter((c) => c.startsWith(current)).map((c) => bashAt ? c.slice(1) : c);
  if (out.length) deps.out(out.join("\n") + "\n");
  return 0;
}
