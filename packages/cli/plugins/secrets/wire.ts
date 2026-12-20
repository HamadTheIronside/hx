// What crosses the wire for the secrets plugin, and the checks both ends share. Never a secret value on the way out.

/** Largest secret value the plugin stores (UTF-8 bytes). */
export const MAX_VALUE_BYTES = 4096;
/** A file alias as the host config names it. */
export const ALIAS = /^[a-z][a-z0-9-]{0,31}(?:\/[a-z][a-z0-9-]{0,31})?$/;
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}$/;
// `sops` holds the file's metadata; SOPS leaves any key ending in `_unencrypted` in plain text; the rest would
// reach an object prototype.
const RESERVED = ["sops", "__proto__", "constructor", "prototype"];

export interface SecretTarget { alias: string; keys: string[]; target: string }

/** `<alias>/<key>[/<key>...]`, at most 8 keys; undefined for anything else. */
export function secretTarget(value: unknown): SecretTarget | undefined {
  if (typeof value !== "string" || value.length > 240) return undefined;
  const [alias = "", ...keys] = value.split("/");
  if (!ALIAS.test(alias) || !keys.length || keys.length > 8) return undefined;
  if (keys.some(k => !SEGMENT.test(k) || k.endsWith("_unencrypted") || RESERVED.includes(k))) return undefined;
  return { alias, keys, target: value };
}

/** A non-empty UTF-8 string of at most MAX_VALUE_BYTES without NUL. */
export const secretValue = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && !value.includes("\0") && new TextEncoder().encode(value).length <= MAX_VALUE_BYTES;

/** Expiry metadata of `<key>`: the plain-text sibling `<key>__hx_expires_unencrypted: YYYY-MM-DD` (SOPS leaves keys ending in
 * `_unencrypted` unencrypted), the fleet's `hx secret set --expires` convention. A date, never a value. */
export const EXPIRY_SUFFIX = "__hx_expires_unencrypted";
/** Default and largest `within` of secrets.expiry, in days. */
export const EXPIRY_WITHIN_DAYS = 14;
export const MAX_EXPIRY_WITHIN_DAYS = 365;

/** A real calendar date as YYYY-MM-DD. */
export function expiryDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const t = Date.parse(value);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === value;
}

export interface SecretName { name: string; file: string }
export interface SecretsList { revision: string; keys: SecretName[] }
export interface SecretsFileCheck { file: string; path: string; keys: number; encrypted: boolean; decryptable: boolean; problem: string | null }
export interface SecretsCheck { revision: string; ok: boolean; files: SecretsFileCheck[] }
export type ExpiryState = "expired" | "soon" | "ok";
export interface SecretExpiry { name: string; file: string; expires: string; daysLeft: number; state: ExpiryState }
export interface SecretsExpiry { revision: string; ok: boolean; withinDays: number; keys: SecretExpiry[]; withoutExpiry: number }
export interface SecretsWrite { target: string; commit: string }
