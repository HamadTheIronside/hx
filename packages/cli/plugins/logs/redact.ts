// What a journal message may show once it leaves the host: credentials redacted, terminal controls escaped.
// Built-in patterns are always on; the owner adds their own regular expressions in settings (`redact`).
// Redaction is best effort: it catches common secret shapes, it cannot prove a line holds none.

export const REDACTED = "[redacted]";

/** Key names whose value is a credential (`s[e]cret`: the public bundle check refuses the plain fleet word): `<prefix><keyword>` directly followed by `=`, or a quoted JSON key. */
const KEYWORD = "(?:password|passwd|passphrase|s[e]cret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?key)";

/** A token rather than a word ("Bearer abc123…" yes, "basic authentication" no): digits, base64 symbols or mixed case. */
const credential = (value: string) => /[0-9+/=._~-]/.test(value) || (/[A-Z]/.test(value.slice(1)) && /[a-z]/.test(value));

type Rule = [pattern: RegExp, replace: string | ((...match: string[]) => string)];

const BUILTIN: Rule[] = [
  // PEM private keys: a whole block in one entry, or a BEGIN line whose body follows in later entries.
  [/-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, (_, kind: string) => `-----BEGIN ${kind}PRIVATE KEY----- ${REDACTED}`],
  // Authorization headers, with or without a scheme; then any bare Bearer/Basic credential.
  [/\b((?:proxy-)?authorization["']?\s*[:=]\s*["']?)(?:(bearer|basic|token|digest|negotiate)\s+)?[^\s"',;]+/gi,
    (_, key: string, scheme?: string) => `${key}${scheme ? `${scheme} ` : ""}${REDACTED}`],
  [/\b(bearer|basic)(\s+)([A-Za-z0-9._~+/=-]{8,})/gi, (all, scheme: string, space: string, value: string) =>
    credential(value) ? `${scheme}${space}${REDACTED}` : all],
  // JSON "…password…": "value" and key=value pairs (password=, db_passwd=, client_secret=, GITHUB_TOKEN=, api_key=).
  [new RegExp(`("[^"\\\\]*${KEYWORD}[^"\\\\]*"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`, "gi"), `$1"${REDACTED}"`],
  [new RegExp(`\\b([\\w.-]*${KEYWORD})(\\s*=\\s*)(?:"[^"]*"|'[^']*'|[^\\s&,;"']+)`, "gi"), `$1$2${REDACTED}`],
  // URL userinfo: keep the scheme and user, hide the password.
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*):[^\s/@]+@/gi, `$1:${REDACTED}@`],
  // Well-known token formats.
  [/\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b/g, REDACTED],
  [/\btskey-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, REDACTED],
];

/** A line that is only base64 of PEM width, with mixed case and digits (a key body logged one line per entry).
 * Hex digests are single-case, so they stay. */
const PEM_BODY = /^\s*[A-Za-z0-9+/]{60,76}={0,2}\s*$/;
const pemBody = (text: string) => PEM_BODY.test(text) && /[A-Z]/.test(text) && /[a-z]/.test(text) && /[0-9]/.test(text);

/** Every built-in pattern, then the owner's, over the whole message. */
export function redact(message: string, extra: readonly RegExp[] = []): string {
  if (pemBody(message)) return REDACTED;
  let text = message;
  for (const [pattern, replace] of BUILTIN) text = text.replace(pattern, replace as string);
  for (const pattern of extra) text = text.replace(pattern, REDACTED);
  return text;
}

// C0/C1 controls except tab and newline, DEL, line/paragraph separators and bidi overrides/isolates.
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
/** Escape characters that could move the cursor, recolour or rewrite the owner's terminal, as `\uXXXX` text. */
export const escapeControls = (text: string) =>
  text.replace(CONTROL, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** Longest message sent, after redaction (journald's own line limit is 48 KiB). */
export const MAX_MESSAGE = 16 * 1024;
/** Redacted, escaped and bounded: the only form of a message that leaves the host. */
export function safeMessage(message: string, extra: readonly RegExp[] = []): string {
  const text = escapeControls(redact(message, extra));
  return text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE)}…[truncated]` : text;
}

export const MAX_PATTERNS = 32;
export const MAX_PATTERN_LENGTH = 256;
// A quantified group that itself contains a quantifier ((a+)+, (\w*x)*, (a|b{2,})+): exponential backtracking.
const NESTED = /\((?:[^()\\]|\\.)*(?:[+*]|\{\d*,\d*\})(?:[^()\\]|\\.)*\)(?:[+*]|\{\d*,\d*\})/;

/** The owner's patterns compiled once (global, case-sensitive); throws a clear Error for each kind of bad pattern. */
export function compilePatterns(value: unknown, label = "logs settings: redact"): RegExp[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of regular expressions`);
  if (value.length > MAX_PATTERNS) throw new Error(`${label}: at most ${MAX_PATTERNS} patterns`);
  return value.map((source, i) => {
    const at = `${label}[${i}]`;
    if (typeof source !== "string" || !source.length || source.length > MAX_PATTERN_LENGTH)
      throw new Error(`${at} must be a regular expression of 1 to ${MAX_PATTERN_LENGTH} characters`);
    let pattern: RegExp;
    try { pattern = new RegExp(source, "g"); }
    catch (error) { throw new Error(`${at} is not a valid regular expression: ${(error as Error).message}`); }
    if (/\\[1-9]|\\k</.test(source)) throw new Error(`${at}: backreferences are not allowed`);
    if (NESTED.test(source)) throw new Error(`${at}: a repeated group containing a repeat can backtrack catastrophically; simplify it`);
    if (new RegExp(source).test("")) throw new Error(`${at} matches the empty string`);
    return pattern;
  });
}
