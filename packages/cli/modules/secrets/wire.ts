// What crosses the wire for the secrets plugin, and the checks both ends share. Never a secret value on the way out.

/** Largest secret value the plugin stores (UTF-8 bytes). */
export const MAX_VALUE_BYTES = 4096;
/** A file alias as the host config names it. */
export const ALIAS = /^[a-z][a-z0-9-]{0,31}$/;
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

export interface SecretName { name: string; file: string }
export interface SecretsList { revision: string; keys: SecretName[] }
export interface SecretsFileCheck { file: string; path: string; keys: number; encrypted: boolean; decryptable: boolean; problem: string | null }
export interface SecretsCheck { revision: string; ok: boolean; files: SecretsFileCheck[] }
export interface SecretsWrite { target: string; commit: string }
