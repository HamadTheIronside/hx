// Small cache for interactive commands; never fetch or scan for cache files on the hot path.
import { join } from "node:path";
import { cachedJson, cacheDir, publishJson, safeCacheKey } from "./cache.ts";
import { embeddedDocuments } from "./embedded.ts";
import { parseOperations } from "./spec.ts";
import type { Deps, NodeInfo, Operation, Peer } from "./types.ts";

const dir = (deps: Deps) => join(cacheDir(deps), "completion-v1");
const roster = (deps: Deps) => join(dir(deps), "peers.json");
const hostFile = (deps: Deps, peer: Peer) => join(dir(deps), `node-${safeCacheKey(peer.dns || peer.name)}.json`);
const dockerFile = (deps: Deps, peer: Peer) => join(dir(deps), `docker-${safeCacheKey(peer.dns || peer.name)}.json`);
const MAX_PEERS = 32;
const MAX_CONTAINERS = 512;
const validPeer = (p: Peer) => !!p && typeof p.name === "string" && typeof p.dns === "string" && Array.isArray(p.ips);

interface HostCommands { official?: string[]; modules: string[]; light?: true | "apply" | "power" | "compute"; drift?: Operation[]; compatible?: true }
export const rememberPeers = (deps: Deps, peers: Peer[]) =>
  publishJson(roster(deps), peers.slice(0, MAX_PEERS).map(({ stableId: _, ...peer }) => peer)).catch(() => {});
export async function rememberHost(deps: Deps, { peer, doc, host: manifest, contractMismatch }: NodeInfo) {
  if (!doc) return;
  const ops = parseOperations(doc, false);
  const official = Array.isArray(manifest?.modules) ? manifest.modules.filter(m => m?.origin === "plugin").map(m => m.name) : [];
  const host: HostCommands = { official, modules: [...new Set(ops.map((op) => op.module))], ...(contractMismatch !== undefined ? { drift: ops, ...(contractMismatch ? {} : { compatible: true as const }) } : manifest?.contractHash.length === 16 ? { light: ops.some((op) => op.module === "gpu") ? "compute" as const : ops.some((op) => op.module === "power") ? "power" as const : ops.some((op) => op.module === "apply") ? "apply" as const : true as const } : {}) };
  await publishJson(hostFile(deps, peer), host).catch(() => {});
}

export async function rememberContainers(deps: Deps, peer: Peer, data: unknown) {
  const entries = (data as { containers?: unknown } | null)?.containers;
  if (!Array.isArray(entries)) return;
  const names = entries.map((entry) => (entry as { name?: unknown } | null)?.name)
    .filter((name): name is string => typeof name === "string" && /^\/?[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/.test(name))
    .map((name) => name.replace(/^\//, ""));
  await publishJson(dockerFile(deps, peer), [...new Set(names)].sort().slice(0, MAX_CONTAINERS)).catch(() => {});
}

export async function cachedContainers(deps: Deps, peers: Peer[]) {
  const lists = await Promise.all(peers.map((peer) => cachedJson(dockerFile(deps, peer), 160 * 1024)));
  return lists.flatMap((list) => Array.isArray(list) ? list.filter((name): name is string => typeof name === "string").slice(0, MAX_CONTAINERS) : []);
}

export async function cachedPeers(deps: Deps): Promise<Peer[]> {
  const peers = await cachedJson(roster(deps), 64 * 1024);
  return Array.isArray(peers) ? peers.slice(0, MAX_PEERS).filter(validPeer) : [];
}

declare const HX_EMBEDDED_COMMANDS: string | undefined;
type CommandParts = { server: Operation[]; light: Operation[]; apply: Operation[]; power: Operation[]; compute: Operation[] };
let operations: Promise<CommandParts & { all: Operation[] }> | undefined;
export const bundledOperations = () => operations ??= (typeof HX_EMBEDDED_COMMANDS === "string"
  ? Promise.resolve(JSON.parse(HX_EMBEDDED_COMMANDS) as CommandParts)
  : embeddedDocuments().then(({ tailnet, light, lightWithApply, lightWithPower, lightWithCompute }) => ({ server: parseOperations(tailnet, false), light: parseOperations(light, false), apply: parseOperations(lightWithApply, false), power: parseOperations(lightWithPower, false), compute: parseOperations(lightWithCompute, false) }))
).then(({ server, light, apply, power, compute }) => ({ server, light, apply, power, compute, all: [...new Map([...server, ...compute].map((op) => [op.id, op])).values()] }));

export async function cachedCommands(deps: Deps, peers: Peer[]) {
  const hosts = await Promise.all(peers.map(async (peer) => ({ peer, data: await cachedJson(hostFile(deps, peer), 128 * 1024) as HostCommands | undefined })));
  return hosts.filter(({ data }) => Array.isArray(data?.modules));
}
