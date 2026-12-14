// Signed update channel, trust layer: DSSE envelopes signed with Ed25519, and a versioned keyring
// whose every successor is signed by the root keys of its predecessor and of itself (TUF-style root
// rotation). The client embeds keyring version 1 (trust-root.json) and walks forward from there.
import { createHash, createPrivateKey, createPublicKey, sign as edSign, verify as edVerify, type KeyObject } from "node:crypto";
import { HxError } from "../tailnet-inventory.ts";

export type Role = "root" | "release" | "attestation";
export const ROLES: readonly Role[] = ["root", "release", "attestation"];

export interface Envelope {
  payloadType: string;
  /** Base64 of the exact signed bytes. */
  payload: string;
  signatures: { keyid: string; sig: string }[];
}

export interface KeyEntry {
  alg: "ed25519";
  /** Base64 of the 32-byte raw public key. */
  public: string;
  roles: Role[];
}

export interface Keyring {
  schema: "hx-keyring/v1";
  version: number;
  /** Source repository releases must attest to (compared verbatim). */
  repository: string;
  keys: Record<string, KeyEntry>;
  thresholds: Record<Role, number>;
}

export const KEYRING_TYPE = "application/vnd.hx.keyring+json";
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");
const b64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** DSSE v1 pre-authentication encoding: what is actually signed. */
export function pae(payloadType: string, body: Uint8Array): Buffer {
  const type = Buffer.from(payloadType, "utf8");
  return Buffer.concat([Buffer.from(`DSSEv1 ${type.length} `), type, Buffer.from(` ${body.length} `), Buffer.from(body)]);
}

/** Key id: SHA-256 of the raw public key, hex. */
export const keyIdOf = (raw: Uint8Array) => createHash("sha256").update(raw).digest("hex");

export function publicKeyFromRaw(raw: Uint8Array): KeyObject {
  if (raw.length !== 32) throw new HxError("an Ed25519 public key is 32 bytes");
  return createPublicKey({ key: Buffer.concat([SPKI_ED25519, raw]), format: "der", type: "spki" });
}

export function rawPublicKey(key: KeyObject): Buffer {
  const der = key.export({ format: "der", type: "spki" });
  if (der.length !== 44 || !der.subarray(0, 12).equals(SPKI_ED25519)) throw new HxError("not an Ed25519 key");
  return der.subarray(12);
}

/** A signer from a PKCS#8 PEM private key (what `release-sign keygen` writes). */
export function signerFromPem(pem: string): { keyid: string; publicKey: string; sign: (data: Uint8Array) => Buffer } {
  let key: KeyObject;
  try { key = createPrivateKey(pem); } catch { throw new HxError("the signing key is not a PEM private key"); }
  if (key.asymmetricKeyType !== "ed25519") throw new HxError("the signing key must be Ed25519");
  const raw = rawPublicKey(createPublicKey(key));
  return { keyid: keyIdOf(raw), publicKey: raw.toString("base64"), sign: (data) => edSign(null, data, key) };
}

export function signEnvelope(payloadType: string, body: Uint8Array, signers: { keyid: string; sign: (d: Uint8Array) => Buffer }[]): Envelope {
  const message = pae(payloadType, body);
  return { payloadType, payload: Buffer.from(body).toString("base64"), signatures: signers.map((s) => ({ keyid: s.keyid, sig: s.sign(message).toString("base64") })) };
}

export function parseEnvelope(raw: unknown, what: string): Envelope {
  const e = raw as Partial<Envelope> | undefined;
  if (!e || typeof e !== "object" || typeof e.payloadType !== "string" || typeof e.payload !== "string" || !b64.test(e.payload) ||
      !Array.isArray(e.signatures) || e.signatures.length === 0 || e.signatures.length > 16 ||
      e.signatures.some((s) => !s || typeof s.keyid !== "string" || typeof s.sig !== "string" || !b64.test(s.sig))) {
    throw new HxError(`${what}: not a signed envelope`);
  }
  return e as Envelope;
}

/**
 * The payload when at least `threshold` distinct keys holding `role` in `keyring` signed it.
 * Unknown key ids and bad signatures are ignored, never counted; a key counts once.
 */
export function openEnvelope(envelope: Envelope, expectedType: string, keyring: Keyring, role: Role, what: string): Buffer {
  if (envelope.payloadType !== expectedType) throw new HxError(`${what}: payload type ${envelope.payloadType}, expected ${expectedType}`);
  const body = Buffer.from(envelope.payload, "base64");
  const message = pae(envelope.payloadType, body);
  const valid = new Set<string>();
  for (const { keyid, sig } of envelope.signatures) {
    const key = Object.hasOwn(keyring.keys, keyid) ? keyring.keys[keyid] : undefined;
    if (!key || !key.roles.includes(role) || valid.has(keyid)) continue;
    const signature = Buffer.from(sig, "base64");
    if (signature.length === 64 && edVerify(null, message, publicKeyFromRaw(Buffer.from(key.public, "base64")), signature)) valid.add(keyid);
  }
  const need = keyring.thresholds[role];
  if (valid.size < need) throw new HxError(`${what}: signature verification failed (${valid.size} of ${need} required ${role} signature${need === 1 ? "" : "s"} from keyring v${keyring.version})`);
  return body;
}

export function parseKeyring(raw: unknown, what = "keyring"): Keyring {
  const k = raw as Partial<Keyring> | undefined;
  const bad = (why: string): never => { throw new HxError(`${what}: ${why}`); };
  if (!k || typeof k !== "object" || k.schema !== "hx-keyring/v1") bad("unknown schema");
  if (!Number.isSafeInteger(k!.version) || k!.version! < 1) bad("version must be a positive integer");
  if (typeof k!.repository !== "string" || !/^https:\/\/\S+$/.test(k!.repository)) bad("repository must be an https URL");
  if (!k!.keys || typeof k!.keys !== "object" || Array.isArray(k!.keys)) bad("keys must be an object");
  for (const [id, entry] of Object.entries(k!.keys!)) {
    if (!entry || entry.alg !== "ed25519" || typeof entry.public !== "string" || !b64.test(entry.public)) bad(`key ${id} is not an Ed25519 key`);
    const raw = Buffer.from(entry.public, "base64");
    if (raw.length !== 32 || keyIdOf(raw) !== id) bad(`key ${id} does not match its public key`);
    if (!Array.isArray(entry.roles) || entry.roles.length === 0 || entry.roles.some((r) => !ROLES.includes(r))) bad(`key ${id} has unknown roles`);
  }
  const t = k!.thresholds as Partial<Record<Role, number>> | undefined;
  for (const role of ROLES) {
    const n = t?.[role];
    if (!Number.isSafeInteger(n) || n! < 1) bad(`threshold for ${role} must be at least 1`);
    const holders = Object.values(k!.keys!).filter((e) => e.roles.includes(role)).length;
    // An empty keyring (no keys at all) is the unconfigured build: valid, but it verifies nothing.
    if (Object.keys(k!.keys!).length && holders < n!) bad(`only ${holders} key(s) hold ${role}, threshold is ${n}`);
  }
  return k as Keyring;
}

/** True when the keyring has no keys: this build was released without an update signing ceremony. */
export const unconfigured = (k: Keyring) => Object.keys(k.keys).length === 0;

/**
 * Verify keyring `version + 1` against `current`: it must be signed by `current`'s root threshold
 * (authorised by the old roots) and its own root threshold (the new roots hold their keys), and keep
 * the repository. Returns the new keyring.
 */
export function verifyRotation(current: Keyring, envelope: Envelope): Keyring {
  const what = `keyring v${current.version + 1}`;
  let next: Keyring;
  try { next = parseKeyring(JSON.parse(openEnvelope(envelope, KEYRING_TYPE, current, "root", what).toString("utf8")), what); }
  catch (e) { throw e instanceof HxError ? e : new HxError(`${what}: invalid JSON`); }
  if (next.version !== current.version + 1) throw new HxError(`${what}: claims version ${next.version}`);
  if (unconfigured(next)) throw new HxError(`${what}: has no keys`);
  if (next.repository !== current.repository) throw new HxError(`${what}: changes the repository`);
  openEnvelope(envelope, KEYRING_TYPE, next, "root", `${what} (self-signature)`);
  return next;
}

/**
 * Walk the rotation chain from `start`: fetch version n+1 until the channel has none (`undefined`).
 * Any invalid link stops the walk with an error: a forged rotation must never be skipped silently.
 */
export async function latestKeyring(start: Keyring, fetchVersion: (version: number) => Promise<unknown | undefined>, maxSteps = 64): Promise<Keyring> {
  let current = start;
  for (let i = 0; i < maxSteps; i++) {
    const raw = await fetchVersion(current.version + 1);
    if (raw === undefined) return current;
    current = verifyRotation(current, parseEnvelope(raw, `keyring v${current.version + 1}`));
  }
  throw new HxError(`keyring chain longer than ${maxSteps} rotations`);
}
