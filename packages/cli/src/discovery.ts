// Peer discovery (tailscale status), host probing and the per-node spec cache.
import { readdir, readFile, rm } from "node:fs/promises";
import { cacheDir, publishJson, safeCacheKey as safe } from "./cache.ts";
import { contractHash, pluginHash, withPlugins } from "./host/define.ts";
import { parseOperations } from "./spec.ts";
import { embeddedDocuments, embeddedFor } from "./embedded.ts";
import { rememberHost, rememberPeers } from "./command-cache.ts";
import { selectOperator, selectPeers, tailscaleState, type TailscaleState } from "./tailnet-inventory.ts";
import { fetchDirect, peerOrigin } from "./tailnet-transport.ts";
import { join } from "node:path";
import type { Deps, NodeInfo, OpenApiDoc, Peer, WellKnown } from "./types.ts";

export { HxError, isGroup, MAC_APP_CLI, matchesNode, namedPeers, parseTailscaleStatus, selectOperator, selectPeer, selectPeers, tailscaleState, type TailscaleState } from "./tailnet-inventory.ts";

export { cacheDir };

const cacheFile = (deps: Deps, node: string, hash: string) => join(cacheDir(deps), `${safe(node)}-${safe(hash)}.json`);

async function getJson<T>(deps: Deps, baseUrl: string, path: string, timeoutMs: number): Promise<T> {
  const signal = AbortSignal.any([deps.signal, deps.timeoutSignal(timeoutMs)]);
  const res = await fetchDirect(deps, baseUrl, path, { signal, headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

async function readCache(deps: Deps, node: string, hash: string): Promise<OpenApiDoc | undefined> {
  try {
    const doc = JSON.parse(await readFile(cacheFile(deps, node, hash), "utf8"));
    return doc && typeof doc === "object" && doc.paths ? doc : undefined;
  } catch {
    return undefined;
  }
}

async function writeCache(deps: Deps, node: string, hash: string, doc: OpenApiDoc): Promise<void> {
  const dir = cacheDir(deps);
  await publishJson(cacheFile(deps, node, hash), doc);
  const prefix = `${safe(node)}-`;
  const keep = `${safe(node)}-${safe(hash)}.json`;
  // Drop this node's specs for older contract hashes (hashes contain no "-", so
  // another node whose name merely starts with ours is never touched).
  for (const f of await readdir(dir)) {
    if (f.startsWith(prefix) && f.endsWith(".json") && f !== keep && !f.slice(prefix.length, -5).includes("-")) {
      await rm(join(dir, f), { force: true });
    }
  }
}

let embeddedPlugins: Promise<Map<string, Set<string>>> | undefined;
/** Every plugin of the embedded light contracts -> the hashes it has in them. */
const knownPlugins = () => embeddedPlugins ??= embeddedDocuments().then(docs => {
  const known = new Map<string, Set<string>>();
  for (const [name, doc] of Object.entries(docs)) {
    const light = name !== "full" && name !== "tailnet";
    for (const op of parseOperations(doc, false)) {
      const hashes = known.get(op.module) ?? new Set<string>();
      if (light) hashes.add(pluginHash(doc, op.module));
      known.set(op.module, hashes);
    }
  }
  return known;
});

/** Plugin -> origin as the host advertises it, or undefined for a host that does not (older builds, the server). */
function advertisedOrigins(host: WellKnown): Map<string, string> | undefined {
  if (!Array.isArray(host.modules)) return undefined;
  const origins = new Map<string, string>();
  for (const entry of host.modules) {
    if (typeof entry?.name !== "string" || !["builtin", "plugin", "module"].includes(entry.origin)) return undefined;
    origins.set(entry.name, entry.origin);
  }
  return origins;
}

async function remoteContractMismatch(host: WellKnown, doc: OpenApiDoc) {
  const known = await knownPlugins();
  const ops = parseOperations(doc, false);
  if (!ops.length) return true;
  if (!ops.some(op => known.has(op.module))) return false;
  if (host.contractHash.length !== 16) return true;
  const origins = advertisedOrigins(host);
  // Only light hosts load extensions. Local plugins are the owner's code: never drift. An official plugin
  // must match its own share of an embedded contract. Builtins together must be exactly an embedded contract.
  const served = new Set(ops.map(op => op.module).filter(module => known.has(module) && origins?.get(module) !== "module"));
  const plugins = [...served].filter(module => origins?.get(module) === "plugin");
  if (plugins.some(module => !known.get(module)!.has(pluginHash(doc, module)))) return true;
  const builtins = new Set([...served].filter(module => origins?.get(module) !== "plugin"));
  if (!builtins.size) return false;
  const hash = contractHash(withPlugins(doc, builtins));
  if (!plugins.length) return !await embeddedFor(host.node, hash);
  return !await embeddedWithout(host.node, hash, new Set(plugins));
}

/** An embedded light contract, less the named official plugins, hashes to `hash` for this node. */
async function embeddedWithout(node: string, hash: string, plugins: ReadonlySet<string>) {
  for (const [name, contract] of Object.entries(await embeddedDocuments())) {
    if (name === "full" || name === "tailnet" || name === "plugins") continue;
    const doc = { ...contract, info: { ...contract.info, title: `hx host ${node}` } };
    const rest = new Set(parseOperations(doc, false).map(op => op.module).filter(module => !plugins.has(module)));
    if (contractHash(withPlugins(doc, rest)) === hash) return true;
  }
  return false;
}

export async function probe(peer: Peer, deps: Deps, direct = false): Promise<NodeInfo> {
  if (!peer.online) return { peer, status: "offline" };
  const address = deps.hostUrl(peer);
  const baseUrl = direct ? peerOrigin(peer, address) : address.replace(/\/$/, "");
  if (!baseUrl) return { peer, status: "no-host", error: "not a direct tailnet address" };
  let host: WellKnown;
  try {
    host = await getJson<WellKnown>(deps, baseUrl, "/.well-known/hx", deps.probeTimeoutMs);
  } catch (e) {
    return { peer, status: "no-host", baseUrl, error: reason(e) };
  }
  if (!host || typeof host.contractHash !== "string" || typeof host.node !== "string") {
    return { peer, status: "no-host", baseUrl, error: "not an hx host" };
  }
  if (host.node !== peer.name) return { peer, status: "no-host", baseUrl, error: "hx host identity does not match the tailnet peer" };
  try {
    const embedded = await embeddedFor(host.node, host.contractHash);
    if (embedded) return { peer, status: "ok", host, doc: embedded, baseUrl };
    let doc = await readCache(deps, host.node, host.contractHash);
    if (!doc) {
      const path = typeof host.openapi === "string" && host.openapi.startsWith("/") ? host.openapi : "/.well-known/hx/openapi.json";
      doc = await getJson<OpenApiDoc>(deps, baseUrl, path, Math.max(deps.probeTimeoutMs * 4, 3000));
      if (!doc?.paths) throw new Error("invalid OpenAPI document");
      // Discovery and routing still work on a read-only cache or with another publisher.
      await writeCache(deps, host.node, host.contractHash, doc).catch(() => {});
    }
    return { peer, status: "ok", host, doc, baseUrl, contractMismatch: await remoteContractMismatch(host, doc) };
  } catch (e) {
    return { peer, status: "error", host, baseUrl, error: `spec fetch failed: ${reason(e)}` };
  }
}

function reason(e: unknown): string {
  const err = e as Error;
  if (err?.name === "TimeoutError" || err?.name === "AbortError") return "timed out";
  return err?.message ?? String(e);
}

/** Discover peers and probe them in parallel. `only` is a selector that limits which are probed. */
export async function discover(deps: Deps, only?: string, direct = false): Promise<NodeInfo[]> {
  return (await discoverWithInventory(deps, only, direct)).nodes;
}

/** Probes may be scoped to a selector; the inventory returned alongside them never is. */
export async function discoverWithInventory(deps: Deps, only?: string, direct = false) {
  const inventory = await tailscaleState(deps);
  const peers = only ? selectPeers(inventory.peers, only, (p) => p) : inventory.peers;
  const [, nodes] = await Promise.all([rememberPeers(deps, inventory.peers), Promise.all(peers.map(peer => probeAndRemember(peer, deps, direct)))]);
  return { nodes, inventory };
}

/** An operator is an exact configured node name, not a DNS alias or an arbitrary available host. */
export async function discoverOperator(deps: Deps, name: string): Promise<{ node?: NodeInfo; inventory: TailscaleState }> {
  const inventory = await tailscaleState(deps);
  const peer = selectOperator(inventory.peers, name, p => p);
  if (!peer) return { inventory };
  const [, node] = await Promise.all([rememberPeers(deps, inventory.peers), probeAndRemember(peer, deps, true)]);
  return { node, inventory };
}

async function probeAndRemember(peer: Peer, deps: Deps, direct = false): Promise<NodeInfo> {
  const info = await probe(peer, deps, direct);
  await rememberHost(deps, info);
  return info;
}