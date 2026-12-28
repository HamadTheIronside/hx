// `hx update` for the public build: a signed channel, staged self-check, atomic swap, post-swap
// health check with automatic restore, `--rollback`, and opt-in automatic updates. Fleet builds
// never reach this file: they update through the operator's distribution server (src/update.ts).
import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { cacheDir } from "../cache.ts";
import { bootService, HOST_SERVICE, restartHostService } from "../host/service.ts";
import { isRuntime } from "../init.ts";
import { HxError } from "../tailnet-inventory.ts";
import type { Deps } from "../types.ts";
import { autoDue, inWindow, type UpdatePolicy } from "./policy.ts";
import { MAX_ARTIFACT_BYTES, verifyAttestation, verifyManifest, type ArtifactRef, type Manifest } from "./release.ts";
import { latestKeyring, parseKeyring, unconfigured, type Keyring } from "./trust.ts";
import trustRoot from "./trust-root.json" with { type: "json" };

// Injected by scripts/public-build.ts: where this build's signed channel lives.
declare const HX_UPDATE_URL: string | undefined;
const BUILD_CHANNEL_URL = typeof HX_UPDATE_URL === "string" ? HX_UPDATE_URL : "";

export const TRUST_ROOT: Keyring = parseKeyring(trustRoot, "embedded keyring");
const METADATA_BYTES = 1024 * 1024;
const METADATA_MS = 30_000;
const ARTIFACT_MS = 10 * 60_000;
/** A root-installed hx is shared with the hx-host service user and every other account. */
const EXEC_MODE = 0o755;

export interface ChannelState {
  checkedAt?: number;
  /** Highest manifest sequence accepted on this device: older ones are a rollback. */
  sequence?: number;
  version?: string;
  /** Highest keyring version verified: a channel that stops serving it is hiding a rotation. */
  keyring?: number;
  /** The last automatic run, for `hx update --status`. */
  last?: { at: number; result: string };
  /** A release that failed here (or was rolled back by hand): automatic updates skip it until a newer sequence. */
  failed?: { sequence: number; version: string; at: number; reason: string };
}

export interface UpdateOptions {
  dryRun?: boolean;
  auto?: boolean;
  channel: string;
  /** Test seam: the embedded keyring. */
  root?: Keyring;
}

const stateFile = (deps: Deps) => join(cacheDir(deps), "update-channel.json");

export async function readChannelState(deps: Deps): Promise<ChannelState> {
  try {
    const raw = JSON.parse(await readFile(stateFile(deps), "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch { return {}; }
}

async function writeChannelState(deps: Deps, state: ChannelState): Promise<void> {
  await mkdir(cacheDir(deps), { recursive: true });
  const tmp = `${stateFile(deps)}.${randomUUID()}`;
  await writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
  await rename(tmp, stateFile(deps));
}

/** The channel base URL: `HX_UPDATE_URL`, else the one compiled in. HTTPS, or HTTP on loopback only. */
export function channelBase(deps: Deps): string {
  const base = (deps.env.HX_UPDATE_URL || BUILD_CHANNEL_URL).replace(/\/+$/, "");
  if (!base) throw new HxError("this hx build has no update channel configured (set HX_UPDATE_URL)");
  let url: URL;
  try { url = new URL(base); } catch { throw new HxError(`invalid update channel URL ${base}`); }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new HxError(`the update channel must use https (got ${url.protocol}//${url.host})`);
  if (url.search || url.hash) throw new HxError("the update channel URL must not have a query or fragment");
  return base;
}

/**
 * Why this executable must not replace itself from the public channel, or undefined. A fleet build
 * (the distribution-server launcher, `HX_LAUNCHER`), a NixOS-managed binary or a source checkout
 * running under Bun all have an owner other than this command.
 */
export function selfUpdateBlocker(deps: Deps): string | undefined {
  if (deps.execPath.startsWith("/nix/store/")) return "managed by NixOS; update it through the system configuration";
  if (deps.launcher || deps.bundlePath) return "a fleet hx install: it is updated by the operator (hx @all update), never by the public channel";
  if (isRuntime(deps.execPath)) return "running from source under bun; nothing to replace";
  if (deps.version === "dev") return "a development build; nothing to replace";
  return undefined;
}

export const assetFor = (deps: Deps) => `hx-${deps.platform}-${deps.arch}`;

async function get(deps: Deps, url: string, ms: number): Promise<Response | undefined> {
  const signal = AbortSignal.any([deps.signal, deps.timeoutSignal(ms)]);
  let res: Response;
  try {
    res = await deps.fetch(url, { signal, redirect: "follow" });
  } catch (e) {
    throw new HxError(`cannot reach the update channel (${url}): ${(e as Error).message || "network error"}`);
  }
  if (res.status === 404) return undefined;
  if (!res.ok) throw new HxError(`${url}: HTTP ${res.status}`);
  return res;
}

/** Read at most `limit` bytes; more is an error, never a truncation. */
async function bounded(res: Response, limit: number, what: string, onChunk?: (chunk: Uint8Array) => Promise<void> | void): Promise<Buffer | number> {
  const declared = Number(res.headers.get("content-length") ?? NaN);
  if (declared > limit) throw new HxError(`${what} is larger than ${limit} bytes`);
  const chunks: Uint8Array[] = [];
  let n = 0;
  for await (const chunk of res.body ?? new ReadableStream<Uint8Array>()) {
    n += chunk.length;
    if (n > limit) throw new HxError(`${what} is larger than ${limit} bytes`);
    if (onChunk) await onChunk(chunk); else chunks.push(chunk);
  }
  return onChunk ? n : Buffer.concat(chunks);
}

async function getJson(deps: Deps, url: string, what: string): Promise<unknown | undefined> {
  const res = await get(deps, url, METADATA_MS);
  if (!res) return undefined;
  try { return JSON.parse((await bounded(res, METADATA_BYTES, what) as Buffer).toString("utf8")); }
  catch (e) { throw e instanceof HxError ? e : new HxError(`${what}: invalid JSON`); }
}

const sha256 = (data: Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");

export interface Resolved {
  manifest: Manifest;
  keyring: Keyring;
  asset: string;
  artifact: ArtifactRef;
  commit: string;
  builder: string;
}

/** Walk the keyring chain, then open the manifest and attestation. Downloads nothing large. */
export async function resolveRelease(deps: Deps, state: ChannelState, channel: string, root: Keyring = TRUST_ROOT): Promise<Resolved> {
  if (unconfigured(root)) throw new HxError("this hx build carries no update signing keys; install a signed release by hand");
  const base = channelBase(deps);
  const keyring = await latestKeyring(root, (v) => getJson(deps, `${base}/keyring/${v}.json`, `keyring v${v}`));
  if ((state.keyring ?? 0) > keyring.version) {
    throw new HxError(`the channel serves keyring v${keyring.version}, but this device already verified v${state.keyring}: refusing a channel that hides a key rotation`);
  }
  const raw = await getJson(deps, `${base}/channel/${channel}.json`, `channel ${channel}`);
  if (raw === undefined) throw new HxError(`the update channel has no ${channel} release`);
  const manifest = verifyManifest(raw, keyring, channel, deps.now());
  if (state.sequence !== undefined && manifest.sequence < state.sequence) {
    throw new HxError(`refusing rollback: the channel offers ${manifest.version} (sequence ${manifest.sequence}), this device already accepted sequence ${state.sequence} (${state.version})`);
  }
  if (state.sequence === manifest.sequence && state.version !== undefined && state.version !== manifest.version) {
    throw new HxError(`the channel signed two releases with sequence ${manifest.sequence} (${state.version} and ${manifest.version}); refusing both`);
  }
  const asset = assetFor(deps);
  const artifact = manifest.artifacts[asset];
  if (!artifact) throw new HxError(`release ${manifest.version} has no build for ${deps.platform}/${deps.arch}`);
  const res = await get(deps, `${base}/${manifest.attestation.path}`, METADATA_MS);
  if (!res) throw new HxError(`release ${manifest.version} has no attestation`);
  const body = await bounded(res, Math.min(manifest.attestation.size, METADATA_BYTES), "attestation") as Buffer;
  if (body.length !== manifest.attestation.size || sha256(body) !== manifest.attestation.sha256) throw new HxError("attestation checksum mismatch");
  let statement: unknown;
  try { statement = JSON.parse(body.toString("utf8")); } catch { throw new HxError("attestation: invalid JSON"); }
  return { manifest, keyring, asset, artifact, ...verifyAttestation(statement, keyring, manifest, asset) };
}

/** Download into a new file in `dir` (created exclusively), bounded by and checked against `ref`. */
async function downloadArtifact(deps: Deps, url: string, ref: ArtifactRef, file: string): Promise<void> {
  const res = await get(deps, url, ARTIFACT_MS);
  if (!res) throw new HxError(`${url}: not found`);
  const handle = await open(file, "wx", 0o700);
  const hasher = new Bun.CryptoHasher("sha256");
  let n: number;
  try {
    n = await bounded(res, Math.min(ref.size, MAX_ARTIFACT_BYTES), basename(url), async (chunk) => { hasher.update(chunk); await handle.write(chunk); }) as number;
    await handle.sync();
  } finally { await handle.close(); }
  const digest = hasher.digest("hex");
  if (n !== ref.size || digest !== ref.sha256) throw new HxError(`checksum mismatch for ${basename(url)} (expected ${ref.sha256}, got ${digest}); nothing was replaced`);
  // Private until verified; then the mode of a shared install.
  await chmod(file, EXEC_MODE);
}

/** `hx version --json` of `path` must report `version`. */
async function selfCheck(deps: Deps, path: string, version: string): Promise<string | undefined> {
  const r = await deps.exec([path, "version", "--json"], { env: { HX_NO_UPDATE_CHECK: "1" } });
  if (r.code !== 0) return `exit ${r.code}${r.stderr.trim() ? `: ${r.stderr.trim().split("\n")[0]}` : ""}`;
  try {
    const reported = JSON.parse(r.stdout)?.version;
    return reported === version ? undefined : `reported ${String(reported)}, expected ${version}`;
  } catch { return "did not print its version"; }
}

const previousPath = (target: string) => join(dirname(target), `.${basename(target)}.previous`);

/** Copy `source` beside `target` and rename it into place. */
async function placeCopy(source: string, target: string): Promise<void> {
  const tmp = join(dirname(target), `.${basename(target)}.${randomUUID()}`);
  try {
    await copyFile(source, tmp);
    await chmod(tmp, EXEC_MODE);
    await rename(tmp, target);
  } catch (e) { await rm(tmp, { force: true }); throw e; }
}

async function writable(dir: string): Promise<void> {
  const probe = join(dir, `.hx-write-${randomUUID()}`);
  try { await writeFile(probe, "", { flag: "wx" }); }
  catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    throw new HxError(code === "EACCES" || code === "EPERM" ? `cannot write ${dir}: run the update as the owner of the hx executable (for example with sudo)` : `cannot write ${dir}: ${(e as Error).message}`);
  } finally { await rm(probe, { force: true }); }
}

export interface Outcome { code: number; from: string; to?: string; restored?: boolean }

/** A boot service keeps running the replaced executable until it restarts. */
async function restartServing(deps: Deps, target: string): Promise<void> {
  const service = await bootService(deps);
  if (!service) return;
  if (service.program === target) await restartHostService(deps);
  else deps.out(`${HOST_SERVICE} runs ${service.program}, not this hx; not restarted\n`);
}

/** Update this executable from the signed channel. */
export async function updateFromChannel(deps: Deps, opts: UpdateOptions): Promise<Outcome> {
  const blocker = selfUpdateBlocker(deps);
  if (blocker) {
    if (opts.auto) throw new HxError(`automatic updates are off for ${blocker.startsWith("a fleet") ? "fleet builds" : "this install"}: ${blocker}`);
    deps.out(`${blocker}\n`);
    return { code: 0, from: deps.version };
  }
  const state = await readChannelState(deps);
  const r = await resolveRelease(deps, state, opts.channel, opts.root);
  const { manifest } = r;
  const record = (extra: Partial<ChannelState> = {}) => writeChannelState(deps, { ...state, checkedAt: deps.now(), keyring: Math.max(state.keyring ?? 0, r.keyring.version), ...extra });
  // resolveRelease refused anything older than the accepted sequence.
  const accepted = { sequence: manifest.sequence, version: manifest.version };
  if (manifest.version === deps.version) {
    await record(accepted);
    deps.out(`hx is up to date (${deps.version}, ${opts.channel})\n`);
    return { code: 0, from: deps.version, to: deps.version };
  }
  if (opts.auto && state.failed?.sequence === manifest.sequence) {
    await record();
    deps.out(`skipping ${manifest.version}: it failed here before (${state.failed.reason}); waiting for a newer release\n`);
    return { code: 0, from: deps.version };
  }
  const summary = `${deps.version} -> ${manifest.version} (${opts.channel} #${manifest.sequence}, commit ${r.commit.slice(0, 12)}, keyring v${r.keyring.version})`;
  if (opts.dryRun) {
    deps.out(`hx update --dry-run: verified ${summary}; nothing installed\n`);
    return { code: 0, from: deps.version, to: manifest.version };
  }
  const target = deps.execPath;
  const dir = dirname(target);
  await writable(dir);
  const staged = join(dir, `.${basename(target)}.update-${randomUUID()}`);
  const fail = async (reason: string) => record({ failed: { sequence: manifest.sequence, version: manifest.version, at: deps.now(), reason } });
  try {
    await downloadArtifact(deps, `${channelBase(deps)}/${r.artifact.path}`, r.artifact, staged);
    const staging = await selfCheck(deps, staged, manifest.version);
    if (staging) {
      await fail(`self-check: ${staging}`);
      throw new HxError(`the new build failed its self-check (${staging}); nothing was replaced`);
    }
    await placeCopy(target, previousPath(target));
    await rename(staged, target);
  } finally { await rm(staged, { force: true }); }
  const health = await selfCheck(deps, target, manifest.version);
  if (health) {
    await placeCopy(previousPath(target), target);
    const back = await selfCheck(deps, target, deps.version);
    await fail(`health check: ${health}`);
    if (back) throw new HxError(`installed ${manifest.version} failed its health check (${health}) and the restored ${deps.version} does not run either (${back}); reinstall hx by hand`);
    deps.err(`hx: installed ${manifest.version} failed its health check (${health}); restored ${deps.version}\n`);
    return { code: 1, from: deps.version, restored: true };
  }
  await record({ ...accepted, failed: undefined });
  deps.out(`hx updated: ${summary}\n`);
  await restartServing(deps, target);
  return { code: 0, from: deps.version, to: manifest.version };
}

export const DOWNLOAD_PLATFORMS = ["linux-x64", "linux-arm64", "darwin-arm64"] as const;

export interface DownloadOptions extends Pick<UpdateOptions, "channel" | "root"> {
  dir: string;
  /** One of {@link DOWNLOAD_PLATFORMS}; default this device's. */
  platform?: string;
  /** Refuse unless the channel offers exactly this version. */
  version?: string;
  json?: boolean;
}

/** Verify a release as an update does and write its binary into `dir`; installs nothing. */
export async function downloadRelease(deps: Deps, opts: DownloadOptions): Promise<number> {
  const [platform, arch] = opts.platform ? opts.platform.split("-") : [deps.platform, deps.arch];
  const target = { ...deps, platform: platform as Deps["platform"], arch: arch! };
  const state = await readChannelState(deps);
  const r = await resolveRelease(target, state, opts.channel, opts.root);
  const { version, sequence } = r.manifest;
  if (opts.version !== undefined && opts.version !== version) throw new HxError(`the ${opts.channel} channel offers ${version}, not ${opts.version}; nothing was downloaded`);
  await mkdir(opts.dir, { recursive: true });
  const file = join(opts.dir, r.asset);
  const staged = `${file}.${randomUUID()}`;
  try {
    await downloadArtifact(deps, `${channelBase(deps)}/${r.artifact.path}`, r.artifact, staged);
    await rename(staged, file);
  } finally { await rm(staged, { force: true }); }
  await writeChannelState(deps, { ...state, keyring: Math.max(state.keyring ?? 0, r.keyring.version), sequence, version });
  deps.out(opts.json ? `${JSON.stringify({ version, sequence, commit: r.commit, sha256: r.artifact.sha256, file })}\n`
    : `hx ${version} (${opts.channel} #${sequence}, commit ${r.commit.slice(0, 12)}) verified and written to ${file}\n`);
  return 0;
}

/** Swap back to the executable the last update replaced, and keep automatic updates off that release. */
export async function rollback(deps: Deps): Promise<number> {
  const blocker = selfUpdateBlocker(deps);
  if (blocker) throw new HxError(`cannot roll back: ${blocker}`);
  const target = deps.execPath;
  const previous = previousPath(target);
  if (!(await stat(previous).catch(() => undefined))?.isFile()) throw new HxError("no previous hx to roll back to");
  await writable(dirname(target));
  const probe = await deps.exec([previous, "version", "--json"], { env: { HX_NO_UPDATE_CHECK: "1" } });
  let old: string | undefined;
  try { old = probe.code === 0 ? JSON.parse(probe.stdout)?.version : undefined; } catch { /* below */ }
  if (typeof old !== "string") throw new HxError("the previous hx does not run; nothing was changed");
  const current = join(dirname(target), `.${basename(target)}.${randomUUID()}`);
  await copyFile(target, current);
  await chmod(current, EXEC_MODE);
  await chmod(previous, EXEC_MODE);
  await rename(previous, target);
  await rename(current, previous);
  const state = await readChannelState(deps);
  if (state.sequence !== undefined) {
    await writeChannelState(deps, { ...state, failed: { sequence: state.sequence, version: deps.version, at: deps.now(), reason: "rolled back by hand" } });
  }
  deps.out(`hx rolled back: ${deps.version} -> ${old}; automatic updates skip ${deps.version}\n`);
  await restartServing(deps, target);
  return 0;
}

/** Body of `hx update --auto` and the detached `__auto-update`: honours the policy's switch and window. */
export async function autoUpdate(deps: Deps, policy: UpdatePolicy, root?: Keyring): Promise<number> {
  if (!policy.auto) { deps.out("automatic updates are off (set update.auto in the config file)\n"); return 0; }
  if (!inWindow(policy.window, deps.now())) { deps.out("outside the update window; nothing to do\n"); return 0; }
  await writeChannelState(deps, { ...(await readChannelState(deps)), checkedAt: deps.now() });
  const note = async (result: string) => writeChannelState(deps, { ...(await readChannelState(deps)), last: { at: deps.now(), result } });
  try {
    const outcome = await updateFromChannel(deps, { auto: true, channel: policy.channel, ...(root ? { root } : {}) });
    await note(outcome.restored ? `failed and restored ${outcome.from}` : outcome.to && outcome.to !== outcome.from ? `updated ${outcome.from} -> ${outcome.to}` : "no update");
    return outcome.code;
  } catch (e) {
    await note(`refused: ${(e as Error).message}`);
    throw e;
  }
}

/** On an ordinary command: start a detached automatic update when one is due. Never throws, never blocks. */
export async function scheduleAutoUpdate(deps: Deps, policy: UpdatePolicy): Promise<boolean> {
  try {
    if (deps.env.HX_NO_UPDATE_CHECK || selfUpdateBlocker(deps)) return false;
    const state = await readChannelState(deps);
    if (!autoDue(policy, state.checkedAt, deps.now())) return false;
    // Stamp first so concurrent invocations do not all start an updater.
    await writeChannelState(deps, { ...state, checkedAt: deps.now() });
    deps.spawnDetached([deps.execPath, "__auto-update"]);
    return true;
  } catch { return false; }
}
