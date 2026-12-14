// Signed update channel, release layer: the channel manifest (signed by `release` keys) and the
// build provenance attestation (an in-toto Statement signed by `attestation` keys). An artifact is
// installable only when both agree on its digest and the attestation names the keyring's repository.
import { HxError } from "../tailnet-inventory.ts";
import { openEnvelope, parseEnvelope, type Keyring } from "./trust.ts";

export const MANIFEST_TYPE = "application/vnd.hx.release+json";
export const STATEMENT_TYPE = "application/vnd.in-toto+json";
export const PROVENANCE = "https://slsa.dev/provenance/v1";
export const BUILD_TYPE = "https://hx.invalid/build/public-release/v1";
/** Hard cap on one artifact download (a compiled hx is ~100 MB). */
export const MAX_ARTIFACT_BYTES = 512 * 1024 * 1024;

export interface ArtifactRef { path: string; sha256: string; size: number }

export interface Manifest {
  schema: "hx-release/v1";
  channel: string;
  version: string;
  /** Strictly increasing per channel: anti-rollback and anti-freeze ordering, independent of the version string. */
  sequence: number;
  issued: string;
  expires: string;
  /** Lowest keyring version the signer used; clients that know a newer one still accept it. */
  keyring: number;
  artifacts: Record<string, ArtifactRef>;
  attestation: ArtifactRef;
}

export interface Statement {
  _type: "https://in-toto.io/Statement/v1";
  subject: { name: string; digest: { sha256: string } }[];
  predicateType: typeof PROVENANCE;
  predicate: {
    buildDefinition: { buildType: string; externalParameters: { repository: string; commit: string; version: string } };
    runDetails: { builder: { id: string } };
  };
}

const hash = /^[0-9a-f]{64}$/;
const channelName = /^[a-z][a-z0-9-]{0,31}$/;
export const assetPattern = /^hx-(linux|darwin)-(x64|arm64)$/;

/** A relative path under the channel base: no scheme, no `..`, no leading slash, no query. */
export const safePath = (p: unknown): p is string =>
  typeof p === "string" && p.length <= 256 && /^[A-Za-z0-9._/-]+$/.test(p) && !p.startsWith("/") && !p.split("/").some((s) => s === "" || s === "." || s === "..");

function ref(raw: unknown, what: string): ArtifactRef {
  const r = raw as Partial<ArtifactRef> | undefined;
  if (!r || !safePath(r.path) || typeof r.sha256 !== "string" || !hash.test(r.sha256) || !Number.isSafeInteger(r.size) || r.size! < 1 || r.size! > MAX_ARTIFACT_BYTES) {
    throw new HxError(`release manifest: invalid ${what}`);
  }
  return r as ArtifactRef;
}

const json = (body: Buffer, what: string): unknown => {
  try { return JSON.parse(body.toString("utf8")); } catch { throw new HxError(`${what}: invalid JSON`); }
};

export function parseManifest(raw: unknown): Manifest {
  const m = raw as Partial<Manifest> | undefined;
  const bad = (why: string): never => { throw new HxError(`release manifest: ${why}`); };
  if (!m || typeof m !== "object" || m.schema !== "hx-release/v1") bad("unknown schema");
  if (typeof m!.channel !== "string" || !channelName.test(m!.channel)) bad("invalid channel");
  if (typeof m!.version !== "string" || !/^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(m!.version)) bad("invalid version");
  if (!Number.isSafeInteger(m!.sequence) || m!.sequence! < 1) bad("sequence must be a positive integer");
  for (const field of ["issued", "expires"] as const) if (typeof m![field] !== "string" || Number.isNaN(Date.parse(m![field]!))) bad(`${field} must be a timestamp`);
  if (Date.parse(m!.expires!) <= Date.parse(m!.issued!)) bad("expires before it was issued");
  if (!Number.isSafeInteger(m!.keyring) || m!.keyring! < 1) bad("keyring must be a positive integer");
  if (!m!.artifacts || typeof m!.artifacts !== "object" || Array.isArray(m!.artifacts) || !Object.keys(m!.artifacts).length) bad("no artifacts");
  for (const [name, r] of Object.entries(m!.artifacts!)) {
    if (!assetPattern.test(name)) bad(`unknown artifact ${name}`);
    ref(r, `artifact ${name}`);
  }
  ref(m!.attestation, "attestation");
  return m as Manifest;
}

/** Open and check the channel manifest: signatures, schema, channel name, expiry and keyring floor. */
export function verifyManifest(raw: unknown, keyring: Keyring, channel: string, now: number): Manifest {
  const body = openEnvelope(parseEnvelope(raw, "release manifest"), MANIFEST_TYPE, keyring, "release", "release manifest");
  const m = parseManifest(json(body, "release manifest"));
  if (m.channel !== channel) throw new HxError(`release manifest: signed for channel ${m.channel}, not ${channel}`);
  if (m.keyring > keyring.version) throw new HxError(`release manifest: needs keyring v${m.keyring}, the channel only proves v${keyring.version}`);
  if (Date.parse(m.expires) <= now) throw new HxError(`release manifest: expired at ${m.expires} (the channel has not been re-signed)`);
  return m;
}

/**
 * Open the attestation and check it binds `asset` (with the manifest's digest) to the keyring's
 * repository, a full commit and the manifest's version. Returns the attested commit.
 */
export function verifyAttestation(raw: unknown, keyring: Keyring, manifest: Manifest, asset: string): { commit: string; builder: string } {
  const what = "attestation";
  const body = openEnvelope(parseEnvelope(raw, what), STATEMENT_TYPE, keyring, "attestation", what);
  const s = json(body, what) as Partial<Statement>;
  const bad = (why: string): never => { throw new HxError(`${what}: ${why}`); };
  if (s?._type !== "https://in-toto.io/Statement/v1" || s.predicateType !== PROVENANCE || !Array.isArray(s.subject)) bad("not an in-toto provenance statement");
  const params = s.predicate?.buildDefinition?.externalParameters;
  const builder = s.predicate?.runDetails?.builder?.id;
  if (s.predicate?.buildDefinition?.buildType !== BUILD_TYPE) bad("unknown build type");
  if (!params || params.repository !== keyring.repository) bad(`built from ${params?.repository ?? "an unknown repository"}, not ${keyring.repository}`);
  if (typeof params!.commit !== "string" || !/^[0-9a-f]{40}$/.test(params!.commit)) bad("commit must be a full 40-character SHA");
  if (params!.version !== manifest.version) bad(`attests version ${params!.version}, the manifest offers ${manifest.version}`);
  if (typeof builder !== "string" || !builder) bad("no builder id");
  const expected = manifest.artifacts[asset]!.sha256;
  const subject = s.subject!.find((x) => x?.name === asset);
  if (!subject || subject.digest?.sha256 !== expected) bad(`does not attest ${asset} with digest ${expected}`);
  return { commit: params!.commit, builder: builder! };
}
