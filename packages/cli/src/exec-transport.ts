// `hx run` on a node that cannot serve Tailscale SSH (the macOS Tailscale app, Windows): the command goes to the
// node's hx host (`exec.run`, the exec plugin), which checks who is calling with tailscaled, runs it as the host's
// account and streams the output back. Same tailnet identity as Tailscale SSH, no SSH key.
import { probe } from "./discovery.ts";
import { terminalSafe } from "./format.ts";
import { errorText, STREAM_HEADERS_TIMEOUT_MS } from "./public/dispatch.ts";
import { selectedPeerRequest } from "./selected-peer-dispatch.ts";
import { parseSse } from "./sse.ts";
import type { Deps, NodeInfo, Peer } from "./types.ts";

export interface ExecSinks {
  onStdout: (chunk: string) => void;
  onStderr: (chunk: string) => void;
  /** The host account the command runs as, from the host's `start` event, before any output. */
  onStart?: (user: string) => void;
}

/** How the command ended: its exit status, or why hx has none (`status` 255, like ssh's own failures). */
export type ExecOutcome = { status: number; user?: string; error?: string };

const PLUGIN = "exec";

/** Whether a probed node's hx host serves the exec plugin, switched on. */
export const servesExec = (node: NodeInfo) => node.status === "ok" && !!node.host?.plugins?.some(p => p?.name === PLUGIN && p.enabled);

/** Probe the node's hx host directly, as exec needs it. */
export const probeExecHost = (peer: Peer, deps: Deps) => probe(peer, deps, true);

/** The node's hx host, when it serves the exec plugin; otherwise why not, in words that say what to do. */
async function execHost(peer: Peer, deps: Deps, probed?: NodeInfo) {
  const node = probed ?? await probeExecHost(peer, deps);
  const none = `@${peer.name} does not serve Tailscale SSH, so hx runs commands there through its hx host`;
  if (node.status !== "ok" || !node.host) return { error: `${none}, and it has none reachable (${node.error ?? node.status}). Install and start hx host on that machine, then enable its exec plugin.` };
  const plugin = node.host.plugins?.find(p => p?.name === PLUGIN);
  if (!plugin) return { error: `${none}, and its hx host (${node.host.version ?? "unknown version"}) has no exec plugin. Update hx on that machine, then run there: hx plugin enable exec` };
  if (!plugin.enabled) return { error: `${none}, and its exec plugin is off. On that machine run: hx plugin enable exec (then restart hx host)` };
  const request = selectedPeerRequest(node, deps);
  return request ? { request } : { error: `${none}, and its hx host address could not be verified` };
}

/** Run `command` on `peer` through its hx host and stream stdout and stderr to `sinks`. Never throws for the remote side.
 * `probed`: the host's probe, when the caller already has it. */
export async function execOnHost(peer: Peer, command: string[], deps: Deps, sinks: ExecSinks, probed?: NodeInfo): Promise<ExecOutcome> {
  const host = await execHost(peer, deps, probed);
  if (!host.request) return { status: 255, error: host.error };
  // Bounded wait for the response headers only: the command itself runs as long as it needs.
  const headers = new AbortController();
  const deadline = deps.timeoutSignal(STREAM_HEADERS_TIMEOUT_MS);
  const expire = () => headers.abort(deadline.reason);
  deadline.addEventListener("abort", expire, { once: true });
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  let user: string | undefined;
  try {
    const res = await host.request("/exec", {
      method: "POST",
      headers: { accept: "text/event-stream", "content-type": "application/json" },
      body: JSON.stringify({ confirm: true, argv: command }),
      signal: AbortSignal.any([deps.signal, headers.signal]),
    });
    deadline.removeEventListener("abort", expire);
    if (!res.ok) return { status: 255, error: `@${peer.name} exec: ${await errorText(res)}` };
    if (!res.body) return { status: 255, error: `@${peer.name} exec: empty answer` };
    for await (const event of parseSse(res.body)) {
      const data = JSON.parse(event.data) as { data?: string; user?: string; status?: number; error?: string };
      if (event.event === "stdout" || event.event === "stderr") {
        const text = decoders[event.event].decode(Buffer.from(data.data ?? "", "base64"), { stream: true });
        if (text) (event.event === "stdout" ? sinks.onStdout : sinks.onStderr)(text);
      } else if (event.event === "start") {
        user = typeof data.user === "string" ? terminalSafe(data.user) : undefined;
        if (user) sinks.onStart?.(user);
      }
      else if (event.event === "exit" && typeof data.status === "number") {
        const tail = { stdout: decoders.stdout.decode(), stderr: decoders.stderr.decode() };
        if (tail.stdout) sinks.onStdout(tail.stdout);
        if (tail.stderr) sinks.onStderr(tail.stderr);
        return { status: data.status, ...(user ? { user } : {}) };
      } else if (event.event === "error") return { status: 255, error: `@${peer.name} exec: ${data.error ?? "failed"}` };
    }
    return { status: 255, error: `@${peer.name} exec: the stream ended without an exit status; the command may have run` };
  } catch (e) {
    if (deps.signal.aborted) return { status: 130 };
    const why = headers.signal.aborted ? `no answer in ${STREAM_HEADERS_TIMEOUT_MS / 1000}s` : (e as Error).message;
    return { status: 255, error: `@${peer.name} exec: ${why}` };
  } finally {
    deadline.removeEventListener("abort", expire);
  }
}
