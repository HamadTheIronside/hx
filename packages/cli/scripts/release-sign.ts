// Sign the public hx update channel (docs/update-channel.md). Private keys are read from a file or
// stdin (`-`), never from arguments or the environment, and are never printed.
//   bun scripts/release-sign.ts keygen --out <new private key file>
//   bun scripts/release-sign.ts keyring --in <keyring.json> --key <pem|-> [--key <pem>]... --out <keyring/N.json>
//   bun scripts/release-sign.ts release --dir <assets> --out <channel dir> --version V --sequence N --commit SHA
//       --repository URL --builder ID --keyring N --release-key <pem|-> --attestation-key <pem|-> [--channel stable] [--expires 90d]
//   bun scripts/release-sign.ts verify --dir <channel dir> [--channel stable] [--root <keyring.json>] [--platform linux --arch x64]
//   bun scripts/release-sign.ts drill
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { BUILD_TYPE, MANIFEST_TYPE, PROVENANCE, STATEMENT_TYPE, assetPattern, verifyManifest, type Manifest, type Statement } from "../src/update-channel/release.ts";
import { KEYRING_TYPE, keyIdOf, latestKeyring, parseKeyring, rawPublicKey, signEnvelope, signerFromPem, type Envelope, type Keyring, type Role } from "../src/update-channel/trust.ts";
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
export function signRelease(input: ReleaseInput, release: Signer[], attestation: Signer[]): Record<string, Uint8Array> {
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
 * Rotation drill with throwaway keys, through the same verification code the client runs:
 * routine release-key rotation, then loss of the online root key recovered with the offline key.
 * Returns the steps it proved; throws on the first that does not hold.
 */
export async function rotationDrill(now = Date.now()): Promise<string[]> {
  const steps: string[] = [];
  const key = () => { const k = generateKey(); return { ...k, signer: signerFromPem(k.pem) }; };
  const [onlineRoot, offlineRoot, release1, release2, newRoot] = [key(), key(), key(), key(), key()];
  const entry = (k: { publicKey: string }, roles: Role[]) => ({ alg: "ed25519" as const, public: k.publicKey, roles });
  const repository = "https://example.invalid/drill/hx";
  const ring = (version: number, keys: Record<string, ReturnType<typeof entry>>): Keyring =>
    ({ schema: "hx-keyring/v1", version, repository, keys, thresholds: { root: 1, release: 1, attestation: 1 } });
  const v1 = ring(1, { [onlineRoot.keyid]: entry(onlineRoot, ["root"]), [offlineRoot.keyid]: entry(offlineRoot, ["root"]), [release1.keyid]: entry(release1, ["release", "attestation"]) });
  const v2 = ring(2, { [onlineRoot.keyid]: entry(onlineRoot, ["root"]), [offlineRoot.keyid]: entry(offlineRoot, ["root"]), [release2.keyid]: entry(release2, ["release", "attestation"]) });
  const v3 = ring(3, { [newRoot.keyid]: entry(newRoot, ["root"]), [offlineRoot.keyid]: entry(offlineRoot, ["root"]), [release2.keyid]: entry(release2, ["release", "attestation"]) });
  const chain: Record<number, Envelope> = {};
  const walk = () => latestKeyring(v1, async (v) => chain[v]);
  const release = (signer: Signer, keyring: number, sequence: number) => {
    const files = signRelease({ channel: "stable", version: `0.0.${sequence}`, sequence, commit: "a".repeat(40), repository, builder: "drill", keyring, issued: now, expiresMs: 86_400_000, assets: { "hx-linux-x64": Buffer.from(`drill ${sequence}`) }, prefix: `v${sequence}` }, [signer], [signer]);
    return JSON.parse(Buffer.from(files["channel/stable.json"]!).toString());
  };
  const refuses = async (what: string, run: () => unknown) => {
    try { await run(); } catch { steps.push(`refused: ${what}`); return; }
    throw new Error(`drill: accepted ${what}`);
  };
  const expect = (ok: boolean, what: string) => { if (!ok) throw new Error(`drill: ${what}`); steps.push(what); };

  expect(verifyManifest(release(release1.signer, 1, 1), await walk(), "stable", now).version === "0.0.1", "keyring v1 release key signs a release");
  chain[2] = signKeyring(v2, [onlineRoot.signer]);
  expect((await walk()).version === 2, "primary root rotates the release key (keyring v2)");
  await refuses("release signed by the retired release key", async () => verifyManifest(release(release1.signer, 1, 2), await walk(), "stable", now));
  expect(verifyManifest(release(release2.signer, 2, 3), await walk(), "stable", now).sequence === 3, "new release key is trusted");
  // The primary root key is lost (or must be presumed compromised): the offline root alone, with the
  // replacement primary self-signing, rotates it out; the old primary can sign nothing afterwards.
  chain[3] = signKeyring(v3, [offlineRoot.signer, newRoot.signer]);
  const recovered = await walk();
  expect(recovered.version === 3 && !(onlineRoot.keyid in recovered.keys), "offline root replaces the primary root (keyring v3)");
  expect(verifyManifest(release(release2.signer, 3, 4), recovered, "stable", now).sequence === 4, "releases continue after the root rotation");
  const attacker = key();
  const hostile = (signers: Signer[], keys = { [attacker.keyid]: entry(attacker, ["root", "release", "attestation"] as Role[]) }) => signKeyring(ring(4, keys), signers);
  for (const [what, envelope] of [
    ["keyring v4 signed by the retired primary root", hostile([onlineRoot.signer, attacker.signer])],
    ["keyring v4 not signed by its own new roots", hostile([newRoot.signer])],
    ["keyring v4 whose payload was edited after signing", (() => {
      const e = signKeyring(ring(4, v3.keys), [newRoot.signer]);
      const body = JSON.parse(Buffer.from(e.payload, "base64").toString());
      body.keys[attacker.keyid] = entry(attacker, ["release"]);
      return { ...e, payload: encode(body).toString("base64") };
    })()],
  ] as const) await refuses(what, async () => { chain[4] = envelope; return walk(); });
  delete chain[4];
  await refuses("release signed by the retired release key after recovery", async () => verifyManifest(release(release1.signer, 3, 5), await walk(), "stable", now));
  return steps;
}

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
      const version = need("version");
      const files = signRelease({
        channel: opt("channel") ?? "stable", version, sequence: Number(need("sequence")), commit: need("commit"), repository: need("repository"),
        builder: need("builder"), keyring: Number(need("keyring")), issued: Date.now(), expiresMs, assets, prefix: opt("prefix") ?? `v${version}`,
      }, [readKey(need("release-key"), stdin)], [readKey(need("attestation-key"), stdin)]);
      writeTree(need("out"), files);
    } else if (command === "verify") {
      const rootPath = opt("root") ?? join(import.meta.dir, "../src/update-channel/trust-root.json");
      await verifyDir(need("dir"), opt("channel") ?? "stable", parseKeyring(JSON.parse(readFileSync(rootPath, "utf8")), rootPath), opt("platform") ?? "linux", opt("arch") ?? "x64");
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
