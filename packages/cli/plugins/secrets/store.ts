// The SOPS + Git store behind the secrets plugin. The host owner's checkout of a Git repository holds SOPS-encrypted
// YAML files; every read uses the remote branch's current commit and every write is one commit pushed to that
// branch and verified on the remote. Plain values exist only in this process, on their way to or from `sops`.
import { join } from "node:path";
import { EXPIRY_SUFFIX, expiryDate, type SecretExpiry, type SecretsCheck, type SecretsExpiry, type SecretsList, type SecretTarget } from "./wire.ts";

export interface SecretsSettings {
  /** Absolute path of the Git checkout that holds the encrypted files. */
  repo: string;
  /** Remote to read from and publish to. */
  remote: string;
  /** Branch on that remote. */
  branch: string;
  /** File alias -> path of a SOPS YAML file inside the repository. */
  files: Record<string, string>;
  /** Absolute path of the age identity SOPS decrypts with (SOPS_AGE_KEY_FILE). */
  ageKeyFile: string;
}

export interface Run { code: number; stdout: string }

/** Process and file access for the store. No call ever passes a secret except as `stdin`. */
export interface StoreIO {
  git(args: string[], cwd?: string): Promise<Run>;
  sops(args: string[], options?: { stdin?: string; cwd?: string }): Promise<Run>;
  /** A regular file's text; throws on anything else. */
  read(path: string): Promise<string>;
  /** Run `fn` with a fresh path for a temporary worktree; the directory is removed afterwards. */
  temp<T>(fn: (tree: string) => Promise<T>): Promise<T>;
}

/** A refusal or failure with a fixed, value-free message and the HTTP status that stands for it. */
export class SecretsProblem extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface SecretsStore {
  list(alias?: string): Promise<SecretsList>;
  check(): Promise<SecretsCheck>;
  /** Expiry metadata only: read from the encrypted files without decrypting anything. */
  expiry(withinDays: number): Promise<SecretsExpiry>;
  mutate(action: "set" | "rm", target: SecretTarget, value?: string): Promise<{ commit: string }>;
}

const SHA = /^(?:[\da-f]{40}|[\da-f]{64})$/;
/** Where the store keeps the fetched remote head, apart from the owner's own refs. */
export const BASE_REF = "refs/hx/secrets/base";
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

const record = (v: unknown) => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const encodedPath = (keys: string[]) => keys.map(k => `[${JSON.stringify(k)}]`).join("");
const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function parseSops(raw: string) {
  let doc: Record<string, unknown> | undefined;
  try { doc = record(Bun.YAML.parse(raw)); } catch { doc = undefined; }
  if (!doc || !record(doc.sops)) throw new SecretsProblem(409, "Not a SOPS file");
  return doc;
}

/** Every leaf below the document root except SOPS metadata, by `/`-joined key path. */
function leaves(value: unknown, parts: string[] = [], out = new Map<string, unknown>()) {
  const obj = record(value);
  if (obj) {
    for (const [k, v] of Object.entries(obj)) {
      if (!parts.length && k === "sops") continue;
      if (!/^[\w.-]+$/.test(k)) throw new SecretsProblem(409, "Unsupported key spelling in a secrets file");
      leaves(v, [...parts, k], out);
    }
  } else out.set(parts.join("/"), value);
  return out;
}

/** Key paths of an encrypted document and their expiry dates; refuses any plain-text leaf but well-formed expiry metadata. */
function inventory(doc: Record<string, unknown>) {
  const all = leaves(doc);
  const keys: string[] = [];
  const expires = new Map<string, string>();
  for (const [key, value] of all) {
    if (key.endsWith(EXPIRY_SUFFIX)) {
      if (!expiryDate(value)) throw new SecretsProblem(409, "A secrets file has invalid expiry metadata (expected YYYY-MM-DD)");
      expires.set(key.slice(0, -EXPIRY_SUFFIX.length), value);
    } else if (typeof value !== "string" || !value.startsWith("ENC[")) throw new SecretsProblem(409, "A secrets file has a plain-text value");
    else keys.push(key);
  }
  // Metadata of a key that no longer exists is ignored.
  return { keys, expires: new Map([...expires].filter(([key]) => all.has(key))) };
}
const encryptedKeys = (doc: Record<string, unknown>) => inventory(doc).keys;
const DAY_MS = 86_400_000;

function pick(value: unknown, keys: string[]) {
  for (const key of keys) {
    const obj = record(value);
    if (!obj || !Object.hasOwn(obj, key)) return undefined;
    value = obj[key];
  }
  return value;
}

export function gitSopsStore(settings: SecretsSettings, io: StoreIO, now: () => number = Date.now): SecretsStore {
  const ok = async (pending: Promise<Run>) => {
    const res = await pending;
    if (res.code !== 0) throw new SecretsProblem(503, "Secret store command failed; check the repository, remote and SOPS key");
    return res.stdout;
  };
  const git = (args: string[], cwd?: string) => ok(io.git(args, cwd));
  const remoteHead = async (cwd?: string) => {
    const [sha, ref] = (await git(["ls-remote", "--exit-code", settings.remote, `refs/heads/${settings.branch}`], cwd)).trim().split("\t");
    if (!sha || !SHA.test(sha) || ref !== `refs/heads/${settings.branch}`) throw new SecretsProblem(503, "Remote branch unavailable");
    return sha;
  };
  /** The remote branch's current commit, fetched into a private ref. */
  const revision = async () => {
    await git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", settings.remote, `+refs/heads/${settings.branch}:${BASE_REF}`]);
    const sha = (await git(["rev-parse", "--verify", `${BASE_REF}^{commit}`])).trim();
    if (!SHA.test(sha)) throw new SecretsProblem(503, "Remote branch unavailable");
    return sha;
  };
  const fileOf = (alias: string) => {
    const path = Object.hasOwn(settings.files, alias) ? settings.files[alias] : undefined;
    if (!path) throw new SecretsProblem(404, "Unknown secrets file alias");
    return path;
  };
  const show = (rev: string, path: string) => git(["show", `${rev}:${path}`]);
  /** Decrypted leaves, kept in this process only. */
  const decrypt = async (raw: string, cwd?: string) => {
    const text = await ok(io.sops(["decrypt", "--input-type", "yaml", "--output-type", "json", "--filename-override", "secrets.yaml"], { stdin: raw, ...(cwd ? { cwd } : {}) }));
    try { return leaves(JSON.parse(text)); } catch { throw new SecretsProblem(503, "SOPS returned an unreadable document"); }
  };

  return {
    async list(alias) {
      if (alias !== undefined) fileOf(alias);
      const rev = await revision();
      const keys = [];
      for (const file of alias !== undefined ? [alias] : Object.keys(settings.files).sort()) {
        for (const key of encryptedKeys(parseSops(await show(rev, fileOf(file))))) keys.push({ name: `${file}/${key}`, file });
      }
      return { revision: rev, keys: keys.sort((a, b) => a.name.localeCompare(b.name)) };
    },

    async check() {
      const rev = await revision();
      const files = [];
      for (const file of Object.keys(settings.files).sort()) {
        const path = fileOf(file);
        const row = { file, path, keys: 0, encrypted: false, decryptable: false, problem: null as string | null };
        try {
          const raw = await show(rev, path);
          row.keys = encryptedKeys(parseSops(raw)).length;
          row.encrypted = true;
          await decrypt(raw);
          row.decryptable = true;
        } catch (error) {
          row.problem = error instanceof SecretsProblem ? error.message : "Unreadable secrets file";
        }
        files.push(row);
      }
      return { revision: rev, ok: files.every(f => f.encrypted && f.decryptable), files };
    },

    async expiry(withinDays) {
      const rev = await revision();
      const at = now();
      const keys: SecretExpiry[] = [];
      let withoutExpiry = 0;
      for (const file of Object.keys(settings.files).sort()) {
        const found = inventory(parseSops(await show(rev, fileOf(file))));
        for (const key of found.keys) {
          const expires = found.expires.get(key);
          if (expires === undefined) { withoutExpiry++; continue; }
          const left = Date.parse(expires) - at;
          const daysLeft = Math.floor(left / DAY_MS);
          keys.push({ name: `${file}/${key}`, file, expires, daysLeft, state: left <= 0 ? "expired" : left <= withinDays * DAY_MS ? "soon" : "ok" });
        }
      }
      keys.sort((a, b) => a.expires.localeCompare(b.expires) || a.name.localeCompare(b.name));
      return { revision: rev, ok: keys.every(k => k.state === "ok"), withinDays, keys, withoutExpiry };
    },

    async mutate(action, target, value) {
      if (Object.hasOwn(settings.files, target.target)) throw new SecretsProblem(400, "Expected a key after the file alias");
      const child = `${target.alias}/${target.keys[0]}`;
      const nested = target.keys.length > 1 && Object.hasOwn(settings.files, child);
      const file = fileOf(nested ? child : target.alias);
      const keys = nested ? target.keys.slice(1) : target.keys;
      const key = keys.join("/");
      const base = await revision();
      return io.temp(async tree => {
        await git([...NO_HOOKS, "worktree", "add", "--quiet", "--detach", tree, base]);
        try {
          const full = join(tree, file);
          const before = await io.read(full).catch(() => { throw new SecretsProblem(409, "Secrets file missing on the remote branch"); });
          const source = parseSops(before);
          encryptedKeys(source);
          for (let i = 1; i < keys.length; i++) {
            const parent = pick(source, keys.slice(0, i));
            if (parent !== undefined && !record(parent)) throw new SecretsProblem(409, "Secret path crosses an existing value");
          }
          const old = pick(source, keys);
          if (old !== undefined && record(old)) throw new SecretsProblem(409, "Secret target is a group of keys, not a value");
          if (action === "rm" && old === undefined) throw new SecretsProblem(404, "Secret not found");
          const expected = await decrypt(before, tree);
          if (action === "set") {
            await ok(io.sops(["set", "--value-stdin", file, encodedPath(keys)], { stdin: JSON.stringify(value), cwd: tree }));
            expected.set(key, value);
          } else {
            await ok(io.sops(["unset", file, encodedPath(keys)], { cwd: tree }));
            expected.delete(key);
            // Its expiry metadata goes with it.
            const metadata = [...keys.slice(0, -1), `${keys.at(-1)}${EXPIRY_SUFFIX}`];
            if (pick(source, metadata) !== undefined) {
              await ok(io.sops(["unset", file, encodedPath(metadata)], { cwd: tree }));
              expected.delete(metadata.join("/"));
            }
            // SOPS leaves an empty mapping behind when the last child goes.
            for (let i = keys.length - 1; i > 0; i--) {
              const branch = record(pick(parseSops(await io.read(full)), keys.slice(0, i)));
              if (!branch || Object.keys(branch).length) break;
              await ok(io.sops(["unset", file, encodedPath(keys.slice(0, i))], { cwd: tree }));
            }
          }
          const after = await io.read(full);
          encryptedKeys(parseSops(after));
          const actual = await decrypt(after, tree);
          if (actual.size !== expected.size || [...expected].some(([k, v]) => !actual.has(k) || !sameValue(v, actual.get(k)))) {
            throw new SecretsProblem(503, "Secret state did not match the requested change; nothing published");
          }
          await git(["add", "--", file], tree);
          await git([...NO_HOOKS, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", `secrets: ${action} ${target.target}`, "--", file], tree);
          const commit = (await git(["rev-parse", "HEAD"], tree)).trim();
          if (!SHA.test(commit)) throw new SecretsProblem(503, "Invalid commit");
          const push = await io.git([...NO_HOOKS, "push", "--quiet", settings.remote, `HEAD:refs/heads/${settings.branch}`], tree);
          const remote = await remoteHead(tree).catch(() => undefined);
          if (remote !== commit) {
            throw push.code === 0
              ? new SecretsProblem(503, "Publication not verified; run secrets list before retrying")
              : new SecretsProblem(409, "The remote branch moved or refused the push; nothing published, retry");
          }
          return { commit };
        } finally {
          await io.git([...NO_HOOKS, "worktree", "remove", "--force", tree]);
        }
      });
    },
  };
}
