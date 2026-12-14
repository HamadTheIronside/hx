// `hx @node run -- <cmd>` over Tailscale SSH (root@<peer> unless a login is given), and the ssh plumbing the built-ins share.
import { HX_SSH_TAG } from "./ssh-tag.ts";
import { jsonValue, nodeResult } from "./call-result.ts";
import { HxError, isGroup, namedPeers, selectPeers, tailscaleState } from "./discovery.ts";
import type { Deps, Peer } from "./types.ts";

export function shQuote(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The peer's Tailscale IP, so SSH works without MagicDNS on this device; DNS name as fallback. */
export const sshHost = (peer: Peer) => peer.ips[0] || peer.dns || peer.name;
export function sshTarget(peer: Peer, user = "root"): string {
  return `${user}@${sshHost(peer)}`;
}

/** Stable known_hosts key per node, independent of how it is addressed. */
export function hostKeyAlias(peer: Peer): string {
  return (peer.dns || peer.name).replace(/\.$/, "");
}

export function sshTransport(peer: Peer, opts: { tty?: boolean; strict?: boolean; direct?: boolean } = {}): string[] {
  return [
    "ssh",
    opts.tty ? "-t" : "-T",
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=8",
    "-o", `StrictHostKeyChecking=${opts.strict ? "yes" : "accept-new"}`,
    "-o", `HostKeyAlias=${hostKeyAlias(peer)}`,
    // Transfers must not be rerouted by user SSH config or reuse a proxied connection.
    ...(opts.direct ? ["-o", `HostName=${sshHost(peer)}`, "-o", "CanonicalizeHostname=no", "-o", "ProxyCommand=none", "-o", "ControlPath=none"] : []),
  ];
}

/** Remote args are re-quoted so the remote shell sees exactly what was typed. */
export function sshCommandArgs(command: string[]): string[] {
  return command.length ? ["--", HX_SSH_TAG + command.map(shQuote).join(" ")] : [];
}

export function sshArgv(peer: Peer, command: string[], opts: { tty?: boolean; user?: string; direct?: boolean } = {}): string[] {
  return [...sshTransport(peer, opts), sshTarget(peer, opts.user), ...sshCommandArgs(command)];
}

/**
 * argv for running `command` on `peer`: this device runs it locally through `sh -c` (Tailscale SSH
 * only answers connections arriving over the tailnet, so SSH to your own node would hit plain sshd),
 * every other node through Tailscale SSH. Both get the same shell-quoted command line.
 */
export function peerArgv(peer: Peer, command: string[], user?: string, tty?: boolean): string[] {
  return peer.self ? ["sh", "-c", command.map(shQuote).join(" ")] : sshArgv(peer, command, { user, tty });
}

/** Buffers chunks and writes whole lines, each starting with `prefix`. */
export function lineWriter(write: (s: string) => void, prefix: string) {
  let pending = "";
  return {
    push(chunk: string) {
      pending += chunk;
      let i: number;
      while ((i = pending.indexOf("\n")) >= 0) {
        write(prefix + pending.slice(0, i + 1));
        pending = pending.slice(i + 1);
      }
    },
    end() {
      if (pending) write(prefix + pending + "\n");
      pending = "";
    },
  };
}

/** Like lineWriter without buffering fragmented lines. */
function chunkLineWriter(write: (s: string) => void, prefix: string) {
  let atStart = true;
  return {
    push(chunk: string) {
      for (let start = 0; start < chunk.length;) {
        const nl = chunk.indexOf("\n", start);
        const end = nl === -1 ? chunk.length : nl + 1;
        write((atStart ? prefix : "") + chunk.slice(start, end));
        atStart = nl !== -1;
        start = end;
      }
    },
    end() { if (!atStart) write("\n"); },
  };
}

/** The nodes `@<sel>` names; offline `all` and tag matches are reported and dropped. Throws on unknown, a named offline node or none online. */
export async function resolvePeers(sel: string, deps: Deps): Promise<Peer[]> {
  // ssh does not need an hx host: any online tailnet peer is a valid target.
  const all = (await tailscaleState(deps)).peers;
  const chosen = selectPeers(all, sel, (p) => p);
  const peers = chosen.filter((p) => p.online);
  if (!isGroup(sel) && !peers.length) throw new HxError(`@${chosen[0]!.name} is offline`);
  const missed = namedPeers(chosen, sel, (p) => p).filter((p) => !p.online);
  if (missed.length) throw new HxError(`${missed.map((p) => `@${p.name} is offline`).join("; ")}; nothing was run`);
  for (const p of chosen) if (!p.online) deps.err(`hx: skipping offline node ${p.name}\n`);
  if (!peers.length) throw new HxError("no online nodes");
  return peers;
}

/** Run on every peer; `prefix` labels lines when more than one node is involved. Returns the worst exit code. */
export async function runOnPeers(peers: Peer[], command: string[], deps: Deps, opts: { json?: boolean; maxBytes?: number; login?: (peer: Peer) => string; tty?: boolean } = {}): Promise<number> {
  const argv = (peer: Peer) => peerArgv(peer, command, opts.login?.(peer), opts.tty);
  if (opts.json) {
    let captured = 0;
    let overflow = false;
    const results = await Promise.all(peers.map(async (peer) => {
      let stdout = "";
      let stderr = "";
      const add = (chunk: string, store: (s: string) => void) => {
        if (overflow) return;
        captured += Buffer.byteLength(chunk);
        overflow = opts.maxBytes !== undefined && captured > opts.maxBytes;
        if (!overflow) store(chunk);
      };
      const status = await deps.spawn(argv(peer), {
        stdin: "ignore", onStdout: (s) => add(s, (v) => { stdout += v; }), onStderr: (s) => add(s, (v) => { stderr += v; }),
      });
      const data = { stdout, stderr };
      return [peer.name, status === 0 ? nodeResult({ ok: true, status, data })
        : { ...nodeResult({ ok: false, status, error: `command exited ${status}` }), data }] as const;
    }));
    if (overflow) throw new HxError(`--max-bytes: output exceeded ${opts.maxBytes} bytes; JSON omitted`);
    deps.out(jsonValue(Object.fromEntries(results), deps) + "\n");
    return results.find(([, r]) => r.status !== 0)?.[1].status ?? 0;
  }
  const fan = peers.length > 1;
  if (opts.tty && !fan) {
    const code = await deps.spawn(argv(peers[0]!), { stdin: "inherit" });
    if (code === 255 && !peers[0]!.self) deps.err(`ssh to ${sshTarget(peers[0]!, opts.login?.(peers[0]!))} failed (exit 255). Is Tailscale SSH enabled on that node?\n`);
    return code;
  }
  const results = await Promise.all(
    peers.map(async (p) => {
      const prefix = fan ? `[${p.name}] ` : "";
      // A pipe may deliver a huge line. Bounded mode cannot buffer until a newline.
      const writer = (write: (s: string) => void) => opts.maxBytes !== undefined
        ? chunkLineWriter(write, prefix) : lineWriter(write, prefix);
      const o = writer(deps.out);
      const e = writer(deps.err);
      const code = await deps.spawn(argv(p), {
        stdin: fan ? "ignore" : "inherit",
        onStdout: fan ? (c) => o.push(c) : (c) => deps.out(c),
        onStderr: fan ? (c) => e.push(c) : (c) => deps.err(c),
      });
      o.end();
      e.end();
      if (code === 255 && !p.self) deps.err(`${prefix}ssh to ${sshTarget(p, opts.login?.(p))} failed (exit 255). Is Tailscale SSH enabled on that node?\n`);
      return code;
    }),
  );
  return results.find((c) => c !== 0) ?? 0;
}