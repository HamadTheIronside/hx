// Inventory from the local Tailscale CLI, independent of HTTP discovery.
import { readFile } from "node:fs/promises";
import { HxError, matchesNode, parseTailscaleStatus, selectPeer, type Peer, type TailscaleState } from "@hx-exec/sdk";
import type { Deps } from "./types.ts";
import { MAC_APP_CLI } from "./host/localapi.ts";

export { MAC_APP_CLI };
export { HxError, matchesNode, parseTailscaleStatus, selectOperator, selectPeer, type TailscaleState } from "@hx-exec/sdk";

/** Inventory source: `tailscale status --json`, or the JSON file named by
 * HX_TAILSCALE_STATUS_FILE for clients whose Tailscale cannot provide the CLI
 * (same shape; the file is re-read on every call). Clear errors when missing / logged out. */

/** Validate HX_TAILNET_PROXY early so a config typo fails clearly, before any send. */
export function tailnetProxy(env: Deps["env"]): string | false {
  const proxy = env?.HX_TAILNET_PROXY;
  if (!proxy) return false;
  const url = URL.parse(proxy);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname
      || (url.pathname !== "" && url.pathname !== "/") || url.search || url.hash) {
    throw new HxError("HX_TAILNET_PROXY must be an http(s) proxy URL without a path, query or fragment");
  }
  return proxy;
}

export async function tailscaleState(deps: Deps, signal?: AbortSignal): Promise<TailscaleState> {
  tailnetProxy(deps.env);
  const statusFile = deps.env?.HX_TAILSCALE_STATUS_FILE;
  if (statusFile) {
    signal?.throwIfAborted();
    let raw: string;
    try {
      raw = await readFile(statusFile, "utf8");
    } catch {
      throw new HxError(`HX_TAILSCALE_STATUS_FILE is not readable: ${statusFile}`);
    }
    signal?.throwIfAborted();
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new HxError(`HX_TAILSCALE_STATUS_FILE is not valid JSON: ${statusFile}`);
    }
    let state: TailscaleState;
    try {
      state = parseTailscaleStatus(json);
    } catch {
      throw new HxError(`HX_TAILSCALE_STATUS_FILE has an invalid peer inventory: ${statusFile}`);
    }
    if (state.backendState !== "Running") {
      throw new HxError(`Tailscale is ${state.backendState}, not connected (HX_TAILSCALE_STATUS_FILE).`);
    }
    if (!state.peers.some((peer) => peer.self)) {
      throw new HxError(`HX_TAILSCALE_STATUS_FILE has no Self peer: ${statusFile}`);
    }
    return state;
  }
  const status = async (cli: string) => {
    signal?.throwIfAborted();
    const result = await deps.exec([cli, "status", "--json"], signal ? { signal } : undefined);
    signal?.throwIfAborted();
    return result;
  };
  let res = await status("tailscale");
  if (res.code === 127 && deps.platform === "darwin") res = await status(MAC_APP_CLI);
  if (res.code === 127) throw new HxError("Tailscale is not installed. Run `hx init`.");
  let json: unknown;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    throw new HxError(`tailscale status failed: ${res.stderr.trim() || "no output"}. Is tailscaled running? Try \`hx init\`.`);
  }
  const state = parseTailscaleStatus(json);
  if (state.backendState !== "Running") {
    throw new HxError(`Tailscale is ${state.backendState}, not connected. Run \`hx init\` to sign in.`);
  }
  if (res.code !== 0) throw new HxError(`tailscale status failed (exit ${res.code})`);
  return state;
}

/** `all`, `a,b` and `tag:x` fan out, whatever they match; a single name, DNS name or IP picks one node. */
export const isGroup = (selector: string | undefined): boolean =>
  !!selector && (selector === "all" || selector.includes(",") || selector.startsWith("tag:"));

/** The peers a selector names, once each, in inventory order. An unknown name or an unused tag is an error. */
export function selectPeers<T>(items: readonly T[], selector: string, peerOf: (item: T) => Peer): T[] {
  const chosen = new Set<T>();
  for (const part of selector.split(",")) {
    if (!part) throw new HxError(`empty node name in @${selector}`, 2);
    if (part === "all") for (const item of items) chosen.add(item);
    else if (part.startsWith("tag:")) {
      const tagged = items.filter((item) => peerOf(item).tags?.includes(part.toLowerCase()));
      if (!tagged.length) {
        const known = [...new Set(items.flatMap((item) => peerOf(item).tags ?? []))].sort();
        throw new HxError(`no node has ${part}. Tags: ${known.join(", ") || "(none)"}`, 2);
      }
      for (const item of tagged) chosen.add(item);
    } else chosen.add(selectPeer(items, part, peerOf));
  }
  return items.filter((item) => chosen.has(item));
}

/**
 * The nodes a group writes out by name. `all` and tags take whatever matches, but a named node is expected:
 * it is never skipped quietly, and a change that cannot reach it is sent to no node.
 */
export function namedPeers<T>(items: readonly T[], selector: string | undefined, peerOf: (item: T) => Peer): T[] {
  if (!isGroup(selector)) return [];
  const names = selector!.split(",").filter((part) => part !== "all" && !part.startsWith("tag:"));
  return [...new Set(names.map((name) => selectPeer(items, name, peerOf)))];
}
