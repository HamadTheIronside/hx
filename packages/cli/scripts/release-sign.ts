// Sign the public hx update channel (docs/hx-update-channel.md). Private keys are read from a file or
// stdin (`-`), never from arguments or the environment, and are never printed. Without
// --attestation-key, the release key signs the manifest and the attestation.
//   bun scripts/release-sign.ts keygen --out <new private key file>
//   bun scripts/release-sign.ts keyring --in <keyring.json> --key <pem|-> [--key <pem>]... --out <keyring/N.json>
//   bun scripts/release-sign.ts release --dir <assets> --out <channel dir> --commit SHA --builder ID --release-key <pem|->
//       [--attestation-key <pem|->] [--channel stable] [--expires 90d] [--version V] [--sequence N] [--keyring N] [--repository URL]
//   bun scripts/release-sign.ts next [--channel stable] [--version V] [--base URL]
// `release` derives what it is not given: --version from GitHub, the latest release of the trust root's repository
// (the release tag is the only source of a version), --repository from the trust root, and --sequence and
// --keyring from the live channel (`next`): the newest keyring the channel
// proves from the trust root, and one past the published manifest's sequence (the same sequence when re-signing
// the version it already offers; 1 when the channel has none).
//   bun scripts/release-sign.ts verify --dir <channel dir> [--channel stable] [--root <keyring.json>] [--platform linux --arch x64]
//   bun scripts/release-sign.ts drill
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { BUILD_TYPE, MANIFEST_TYPE, PROVENANCE, STATEMENT_TYPE, assetPattern, parseManifest, verifyManifest, type Manifest, type Statement } from "../src/update-channel/release.ts";
import { KEYRING_TYPE, keyIdOf, latestKeyring, openEnvelope, parseEnvelope, parseKeyring, rawPublicKey, signEnvelope, signerFromPem, type Envelope, type Keyring, type Role } from "../src/update-channel/trust.ts";
import { channelUrl } from "./public-build.ts";
import { parseDuration } from "../src/update-channel/policy.ts";

export type Signer = ReturnType<typeof signerFromPem>;

export function generateKey(): { pem: string; keyid: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const raw = rawPublicKey(publicKey);
  return { pem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(), keyid: keyIdOf(raw), publicKey: raw.toString("base64") };
}

const encode = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + "\n");

export function signKeyring(keyring: Keyring, signers: Signer[]): Envelope {
  return signEnvelope(KEYRING_TYPE, encode(parseKeyring(keyring)), signers);
}

export interface ReleaseInput {
  channel: string;
  version: string;
  sequence: number;
  commit: string;
  repository: string;
  builder: string;
  keyring: number;
  issued: number;
  expiresMs: number;
  /** Asset name -> bytes. */
  assets: Record<string, Uint8Array>;
  /** Path prefix for this release's files under the channel base, e.g. `v0.2.0`. */
  prefix: string;
}

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** The files of one release as channel paths -> bytes: artifacts, attestation and the channel manifest. */
export function signRelease(input: ReleaseInput, release: Signer[], attestation: Signer[] = release): Record<string, Uint8Array> {
  if (!/^[0-9a-f]{40}$/.test(input.commit)) throw new Error("--commit must be a full 40-character SHA");
  const files: Record<string, Uint8Array> = {};
  const artifacts: Manifest["artifacts"] = {};
  for (const [name, bytes] of Object.entries(input.assets)) {
    if (!assetPattern.test(name)) throw new Error(`not a release asset: ${name}`);
    const path = `${input.prefix}/${name}`;
    files[path] = bytes;
    artifacts[name] = { path, sha256: sha(bytes), size: bytes.length };
  }
  const statement: Statement = {
    _type: "https://in-toto.io/Statement/v1",
    subject: Object.entries(artifacts).map(([name, a]) => ({ name, digest: { sha256: a.sha256 } })),
    predicateType: PROVENANCE,
    predicate: {
      buildDefinition: { buildType: BUILD_TYPE, externalParameters: { repository: input.repository, commit: input.commit, version: input.version } },
      runDetails: { builder: { id: input.builder } },
    },
  };
  const attestationBytes = encode(signEnvelope(STATEMENT_TYPE, encode(statement), attestation));
  const attestationPath = `${input.prefix}/attestation.json`;
  files[attestationPath] = attestationBytes;
  const manifest: Manifest = {
    schema: "hx-release/v1", channel: input.channel, version: input.version, sequence: input.sequence,
    issued: new Date(input.issued).toISOString(), expires: new Date(input.issued + input.expiresMs).toISOString(), keyring: input.keyring,
    artifacts, attestation: { path: attestationPath, sha256: sha(attestationBytes), size: attestationBytes.length },
  };
  files[`channel/${input.channel}.json`] = encode(signEnvelope(MANIFEST_TYPE, encode(manifest), release));
  return files;
}

/**
 * Rotation drill with throwaway keys, through the same verification code the client runs, on the
 * two-key layout (root; release, which also attests): release-key rotation, then root-key rotation.
 * Returns the steps it proved; throws on the first that does not hold.
 */
export async function rotationDrill(now = Date.now()): Promise<string[]> {
  const steps: string[] = [];
  const key = () => { const k = generateKey(); return { ...k, signer: signerFromPem(k.pem) }; };
  type Key = ReturnType<typeof key>;
  const [root1, root2, release1, release2] = [key(), key(), key(), key()];
  const entry = (k: Key, roles: Role[]) => ({ alg: "ed25519" as const, public: k.publicKey, roles });
  const repository = "https://example.invalid/drill/hx";
  const ring = (version: number, root: Key, release: Key): Keyring => ({
    schema: "hx-keyring/v1", version, repository, thresholds: { root: 1, release: 1, attestation: 1 },
    keys: { [root.keyid]: entry(root, ["root"]), [release.keyid]: entry(release, ["release", "attestation"]) },
  });
  const v1 = ring(1, root1, release1);
  const v2 = ring(2, root1, release2);
  const v3 = ring(3, root2, release2);
  const chain: Record<number, Envelope> = {};
  const walk = () => latestKeyring(v1, async (v) => chain[v]);
  const release = (signer: Signer, keyring: number, sequence: number) => {
    const files = signRelease({ channel: "stable", version: `0.0.${sequence}`, sequence, commit: "a".repeat(40), repository, builder: "drill", keyring, issued: now, expiresMs: 86_400_000, assets: { "hx-linux-x64": Buffer.from(`drill ${sequence}`) }, prefix: `v${sequence}` }, [signer]);
    return JSON.parse(Buffer.from(files["channel/stable.json"]!).toString());
  };
  const refuses = async (what: string, run: () => unknown) => {
    try { await run(); } catch { steps.push(`refused: ${what}`); return; }
    throw new Error(`drill: accepted ${what}`);
  };
  const expect = (ok: boolean, what: string) => { if (!ok) throw new Error(`drill: ${what}`); steps.push(what); };

  expect(verifyManifest(release(release1.signer, 1, 1), await walk(), "stable", now).version === "0.0.1", "keyring v1 release key signs a release");
  chain[2] = signKeyring(v2, [root1.signer]);
  expect((await walk()).version === 2, "root rotates the release key (keyring v2)");
  await refuses("release signed by the retired release key", async () => verifyManifest(release(release1.signer, 1, 2), await walk(), "stable", now));
  expect(verifyManifest(release(release2.signer, 2, 3), await walk(), "stable", now).sequence === 3, "new release key is trusted");
  // Root rotation: the old root authorises, the new root proves it holds its key.
  chain[3] = signKeyring(v3, [root1.signer, root2.signer]);
  const rotated = await walk();
  expect(rotated.version === 3 && !(root1.keyid in rotated.keys), "root key is replaced (keyring v3)");
  expect(verifyManifest(release(release2.signer, 3, 4), rotated, "stable", now).sequence === 4, "releases continue after the root rotation");
  const attacker = key();
  const hostile = (signers: Signer[]) => signKeyring({ ...v3, version: 4, keys: { [attacker.keyid]: entry(attacker, ["root", "release", "attestation"]) } }, signers);
  for (const [what, envelope] of [
    ["keyring v4 signed by the retired root", hostile([root1.signer, attacker.signer])],
    ["keyring v4 signed by the release key", hostile([release2.signer, attacker.signer])],
    ["keyring v4 not signed by its own new root", hostile([root2.signer])],
    ["keyring v4 whose payload was edited after signing", (() => {
      const e = signKeyring(ring(4, root2, release2), [root2.signer]);
      const body = JSON.parse(Buffer.from(e.payload, "base64").toString());
      body.keys[attacker.keyid] = entry(attacker, ["release"]);
      return { ...e, payload: encode(body).toString("base64") };
    })()],
  ] as const) await refuses(what, async () => { chain[4] = envelope; return walk(); });
  delete chain[4];
  await refuses("release signed by the retired release key after the root rotation", async () => verifyManifest(release(release1.signer, 3, 5), await walk(), "stable", now));
  return steps;
}

export interface NextRelease { version: string; sequence: number; keyring: number; published?: { version: string; sequence: number } }

/**
 * What the next release on `channel` is signed with, read from the live channel at `base` with the client's own
 * checks: the keyring chain is walked from `root`, and the published manifest must verify against it (an expired
 * one still counts for its sequence). A missing manifest means the first release, sequence 1.
 */
export async function nextRelease(base: string, channel: string, version: string, root: Keyring,
  fetcher: (url: string) => Promise<Response> = (url) => fetch(url, { redirect: "follow" })): Promise<NextRelease> {
  const get = async (path: string) => {
    const res = await fetcher(`${base.replace(/\/+$/, "")}/${path}`);
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`${base}/${path}: HTTP ${res.status}`);
    return await res.json() as unknown;
  };
  const keyring = await latestKeyring(root, (v) => get(`keyring/${v}.json`));
  const raw = await get(`channel/${channel}.json`);
  if (raw === undefined) return { version, sequence: 1, keyring: keyring.version };
  const body = openEnvelope(parseEnvelope(raw, "release manifest"), MANIFEST_TYPE, keyring, "release", "release manifest");
  const m = parseManifest(JSON.parse(body.toString("utf8")));
  if (m.channel !== channel) throw new Error(`the published manifest is for channel ${m.channel}, not ${channel}`);
  return { version, sequence: m.version === version ? m.sequence : m.sequence + 1, keyring: keyring.version, published: { version: m.version, sequence: m.sequence } };
}

type Fetcher = (url: string) => Promise<Response>;
const httpGet: Fetcher = (url) => fetch(url, { redirect: "follow", headers: { accept: "application/vnd.github+json" } });

/** The version of the latest GitHub release of `repository` (prereleases such as the channel's are never latest). */
export async function latestReleaseVersion(repository: string, fetcher: Fetcher = httpGet): Promise<string> {
  const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)$/.exec(repository);
  if (!m) throw new Error(`${repository} is not a GitHub repository: pass --version`);
  const res = await fetcher(`https://api.github.com/repos/${m[1]}/releases/latest`);
  if (!res.ok) throw new Error(`latest release of ${m[1]}: HTTP ${res.status} (pass --version)`);
  const tag = ((await res.json()) as { tag_name?: unknown }).tag_name;
  if (typeof tag !== "string" || !/^v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.]+)?$/.test(tag)) throw new Error(`latest release of ${m[1]} has tag ${String(tag)}, not vX.Y.Z`);
  return tag.slice(1);
}

const trustRootAt = (path?: string): Keyring => {
  const file = path ?? join(import.meta.dir, "../src/update-channel/trust-root.json");
  return parseKeyring(JSON.parse(readFileSync(file, "utf8")), file);
};

function readKey(path: string, stdinUsed: { used: boolean }): Signer {
  if (path === "-") {
    if (stdinUsed.used) throw new Error("only one key may come from stdin");
    stdinUsed.used = true;
    return signerFromPem(readFileSync(0, "utf8"));
  }
  return signerFromPem(readFileSync(path, "utf8"));
}

function writeTree(out: string, files: Record<string, Uint8Array>) {
  for (const [path, bytes] of Object.entries(files)) {
    const file = join(out, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
    console.log(`wrote ${relative(process.cwd(), file)}`);
  }
}

async function verifyDir(dir: string, channel: string, root: Keyring, platform: string, arch: string) {
  const { resolveRelease } = await import("../src/update-channel/apply.ts");
  const base = "https://verify.invalid";
  const deps = {
    env: { HX_UPDATE_URL: base }, platform, arch, now: Date.now, signal: new AbortController().signal, timeoutSignal: (ms: number) => AbortSignal.timeout(ms),
    fetch: async (url: string) => {
      const path = join(dir, url.slice(base.length + 1));
      return existsSync(path) ? new Response(readFileSync(path)) : new Response("missing", { status: 404 });
    },
  } as unknown as Parameters<typeof resolveRelease>[0];
  const r = await resolveRelease(deps, {}, channel, root);
  const artifact = readFileSync(join(dir, r.artifact.path));
  if (sha(artifact) !== r.artifact.sha256 || artifact.length !== r.artifact.size) throw new Error(`${r.artifact.path} does not match the manifest`);
  console.log(`ok: ${channel} ${r.manifest.version} #${r.manifest.sequence} (keyring v${r.keyring.version}, commit ${r.commit}, ${r.asset} ${r.artifact.sha256})`);
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  const all = (name: string) => args.flatMap((a, i) => (a === `--${name}` && args[i + 1] !== undefined ? [args[i + 1]!] : []));
  const opt = (name: string) => all(name)[0];
  const need = (name: string) => opt(name) ?? (() => { throw new Error(`--${name} is required`); })();
  const stdin = { used: false };
  try {
    if (command === "keygen") {
      const out = resolve(need("out"));
      const k = generateKey();
      writeFileSync(out, k.pem, { mode: 0o600, flag: "wx" });
      console.log(JSON.stringify({ [k.keyid]: { alg: "ed25519", public: k.publicKey, roles: ["<root|release|attestation>"] } }, null, 2));
      console.error(`private key written to ${out} (mode 0600); encrypt it with SOPS or move it offline now`);
    } else if (command === "keyring") {
      const keyring = parseKeyring(JSON.parse(readFileSync(need("in"), "utf8")), need("in"));
      const signers = all("key").map((p) => readKey(p, stdin));
      if (!signers.length) throw new Error("--key is required (old roots and new roots)");
      writeTree(dirname(resolve(need("out"))), { [need("out").split("/").pop()!]: encode(signKeyring(keyring, signers)) });
    } else if (command === "release") {
      const dir = need("dir");
      const assets = Object.fromEntries(readdirSync(dir).filter((n) => assetPattern.test(n)).map((n) => [n, readFileSync(join(dir, n))]));
      if (!Object.keys(assets).length) throw new Error(`${dir} has no hx-<os>-<arch> assets`);
      const expiresMs = parseDuration(opt("expires") ?? "90d");
      if (!expiresMs) throw new Error("--expires must be a duration such as 90d");
      const root = trustRootAt(opt("root"));
      const version = (opt("version") ?? await latestReleaseVersion(root.repository)).replace(/^v/, "");
      const derive = () => {
        const base = opt("base") ?? channelUrl(true);
        if (!base) throw new Error("no update channel to read --sequence and --keyring from: pass them, or --base");
        return nextRelease(base, opt("channel") ?? "stable", version, root);
      };
      const next = opt("sequence") && opt("keyring") ? undefined : await derive();
      const sequence = Number(opt("sequence") ?? next!.sequence);
      const keyringVersion = Number(opt("keyring") ?? next!.keyring);
      const repository = opt("repository") ?? root.repository;
      console.log(`signing ${version} for ${repository}: sequence ${sequence}, keyring v${keyringVersion}${next?.published ? ` (published: ${next.published.version} #${next.published.sequence})` : next ? " (first release on this channel)" : ""}`);
      // Single-key mode: one key in both roles, read once so it can come from stdin.
      const releasePath = need("release-key");
      const attestationPath = args.includes("--attestation-key") ? need("attestation-key") : releasePath;
      const releaseKey = readKey(releasePath, stdin);
      const attestationKey = attestationPath === releasePath ? releaseKey : readKey(attestationPath, stdin);
      const files = signRelease({
        channel: opt("channel") ?? "stable", version, sequence, commit: need("commit"), repository,
        builder: need("builder"), keyring: keyringVersion, issued: Date.now(), expiresMs, assets, prefix: opt("prefix") ?? `v${version}`,
      }, [releaseKey], [attestationKey]);
      writeTree(need("out"), files);
    } else if (command === "next") {
      const base = opt("base") ?? channelUrl(true);
      if (!base) throw new Error("no update channel configured: pass --base");
      const root = trustRootAt(opt("root"));
      const version = (opt("version") ?? await latestReleaseVersion(root.repository)).replace(/^v/, "");
      console.log(JSON.stringify({ ...(await nextRelease(base, opt("channel") ?? "stable", version, root)), tag: `v${version}`, base, repository: root.repository }));
    } else if (command === "verify") {
      await verifyDir(need("dir"), opt("channel") ?? "stable", trustRootAt(opt("root")), opt("platform") ?? "linux", opt("arch") ?? "x64");
    } else if (command === "drill") {
      for (const step of await rotationDrill()) console.log(`ok: ${step}`);
      console.log("rotation drill passed");
    } else {
      throw new Error("usage: release-sign.ts keygen|keyring|release|verify|drill (see the header)");
    }
  } catch (e) {
    console.error(`release-sign: ${(e as Error).message}`);
    process.exit(1);
  }
}
