// `hx @<node> plugin enable|disable` and `hx @<node>|@all update`: the node's own hx does the work, reached like
// `hx run` (Tailscale SSH as your login, else the node's exec plugin as its host account). No host route changes
// config or binaries, so shell access is the permission.
import { discover } from "../discovery.ts";
import { runOnPeers } from "../remote.ts";
import { HxError, isGroup, namedPeers, selectPeer, tailscaleState } from "../tailnet-inventory.ts";
import type { Deps, Peer } from "../types.ts";

/**
 * Runs on the node. `$1` says when a non-root login needs sudo: `service` when the boot service (and so its
 * system-wide config) is installed, `binary` when the directory holding hx is not writable. The rest is the hx command.
 */
export const REMOTE_HX = `hx=$(command -v hx) || hx=$HOME/.local/bin/hx
[ -x "$hx" ] || { echo "hx: not installed on this node" >&2; exit 127; }
need=$1; shift
if [ "$(id -u)" != 0 ]; then
  if { [ "$need" = service ] && systemctl is-enabled --quiet hx-host 2>/dev/null; } ||
     { [ "$need" = binary ] && [ ! -w "$(dirname "$hx")" ]; }; then
    if [ -t 0 ]; then exec sudo "$hx" "$@"; fi
    exec sudo -n "$hx" "$@"
  fi
fi
exec "$hx" "$@"`;

export interface RemoteOptions {
  need: "service" | "binary";
  login: (node: string) => string;
  json?: boolean;
}

/**
 * The hosts a group reaches: nodes running an hx host, the rest named on stderr so nothing is left out silently.
 * A node written out by name is taken as it is (its host may be the broken thing), and must be online.
 */
async function hostPeers(selector: string, deps: Deps): Promise<Peer[]> {
  const nodes = await discover(deps, selector, true);
  const named = new Set(namedPeers(nodes, selector, (n) => n.peer));
  const offline = [...named].filter((n) => !n.peer.online);
  if (offline.length) throw new HxError(`${offline.map((n) => `@${n.peer.name} is offline`).join("; ")}; nothing was run`);
  for (const n of nodes) {
    if (n.status !== "ok" && !named.has(n)) deps.err(`hx: @${n.peer.name}: ${n.status === "offline" ? "offline" : n.status === "no-host" ? "no hx host" : n.error ?? "unreachable"}, skipped\n`);
  }
  const peers = nodes.filter((n) => n.status === "ok" || named.has(n)).map((n) => n.peer);
  if (!peers.length) throw new HxError("no reachable node runs an hx host");
  return peers;
}

export async function remoteHx(selector: string, args: string[], deps: Deps, options: RemoteOptions): Promise<number> {
  // One node needs no hx host: it may be the broken thing being updated or rolled back.
  const peers = isGroup(selector) ? await hostPeers(selector, deps) : [selectPeer((await tailscaleState(deps)).peers, selector, (p) => p)];
  if (!peers[0]!.online) throw new HxError(`@${peers[0]!.name} is offline`);
  const code = await runOnPeers(peers, ["sh", "-c", REMOTE_HX, "hx-remote", options.need, ...args], deps,
    // A lone node gets your terminal, so its own confirmation and sudo prompts work. Piped output stays byte-clean.
    { json: options.json, login: (peer) => options.login(peer.name),
      tty: !isGroup(selector) && deps.tty.stdin && deps.tty.stdout && deps.tty.stderr });
  if (code === 2) deps.err("hx: if the node's hx is older than this one, update it first: hx @<node> update\n");
  return code;
}
