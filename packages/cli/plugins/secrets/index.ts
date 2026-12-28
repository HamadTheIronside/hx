// Plugin `secrets`: write-only secrets on the host owner's operator machine. Names can be listed and the store
// checked; values can be set and removed but are never returned. The store is SOPS-encrypted YAML in a Git
// repository; each write is one verified commit on the configured remote branch.
//
// Every procedure has `access: "secret"`: the host checks the caller with a fresh whois on every call (owner
// login only, tagged nodes refused) and hands the login in as `caller`. A host that did not (an older or
// misconfigured host, a by-path load) gets a refusal, and so does a host without an audit sink. Every call and
// every refusal the plugin sees leaves an audit row: who, what, which target, the outcome. Never a value.
//
// There are no defaults: the host config names the repository, remote, branch, files and age key. Enable it
// on one host, the one that holds the age key; other hosts may set only `forwardTo` to that node's name.
import { defineModule, type AuditRow, type ProcedureContext } from "@hx-exec/sdk";
import { gitSopsStore, SecretsProblem, type SecretsSettings, type SecretsStore, type StoreIO } from "./store.ts";
import { ALIAS, EXPIRY_WITHIN_DAYS, MAX_EXPIRY_WITHIN_DAYS, MAX_VALUE_BYTES, secretTarget, secretValue } from "./wire.ts";

export type { SecretsSettings } from "./store.ts";

const SETTING_KEYS = ["repo", "remote", "branch", "files", "ageKeyFile"] as const;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const absolute = (v: unknown): v is string => typeof v === "string" && v.startsWith("/") && !v.includes("\0") && !v.split("/").includes("..") && v.length <= 4096;
const REMOTE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9_.\/-]{0,127}$/;
const FILE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}){0,15}\.ya?ml$/;

/** `{"forwardTo": "<node>"}`: serve the procedures here, against the store on that node. */
export interface SecretsForward { forwardTo: string }
const NODE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;

/** Validate host-supplied settings: `forwardTo` alone, or every store key; nothing is defaulted. */
export function secretsSettings(value: unknown): SecretsSettings | SecretsForward {
  if (!isObject(value)) throw new Error(`expected {${SETTING_KEYS.map(k => `"${k}"`).join(", ")}}; secrets has no defaults`);
  if (value.forwardTo !== undefined) {
    if (Object.keys(value).length > 1) throw new Error("forwardTo cannot be combined with other settings: the store is on that node");
    if (typeof value.forwardTo !== "string" || !NODE.test(value.forwardTo)) throw new Error("forwardTo: expected a tailnet node name");
    return { forwardTo: value.forwardTo };
  }
  const unknown = Object.keys(value).find(k => !(SETTING_KEYS as readonly string[]).includes(k));
  if (unknown !== undefined) throw new Error(`unknown key "${unknown}" (expected ${SETTING_KEYS.join(", ")})`);
  const missing = SETTING_KEYS.find(k => value[k] === undefined);
  if (missing !== undefined) throw new Error(`"${missing}" is required; secrets has no defaults`);
  const { repo, remote, branch, files, ageKeyFile } = value;
  if (!absolute(repo)) throw new Error("repo: expected an absolute path of a Git checkout");
  if (typeof remote !== "string" || !REMOTE.test(remote)) throw new Error("remote: expected a Git remote name such as origin");
  if (typeof branch !== "string" || !BRANCH.test(branch) || branch.includes("..") || branch.includes("//") || branch.endsWith("/") || branch.endsWith(".lock")) {
    throw new Error("branch: expected a branch name such as main");
  }
  if (!absolute(ageKeyFile)) throw new Error("ageKeyFile: expected an absolute path of an age identity file");
  if (!isObject(files) || !Object.keys(files).length || Object.keys(files).length > 32) throw new Error('files: expected 1 to 32 entries of "<alias>": "<path in repo>.yaml"');
  const paths = new Set<string>();
  for (const [alias, path] of Object.entries(files)) {
    if (!ALIAS.test(alias)) throw new Error(`files: alias "${alias}" must match ${ALIAS.source}`);
    if (typeof path !== "string" || !FILE.test(path) || path.split("/").some(part => part === "." || part === "..")) {
      throw new Error(`files.${alias}: expected a relative .yaml path inside the repository`);
    }
    if (paths.has(path)) throw new Error(`files.${alias}: ${path} is already named by another alias`);
    paths.add(path);
  }
  return { repo, remote, branch, files: { ...files } as Record<string, string>, ageKeyFile };
}

const TEXT = { type: "string" } as const;
const SHA = { type: "string", "x-hx-format": "hidden" } as const;
const access = { access: "secret" } as const;
export const secretsListResponse = { type: "object", required: ["revision", "keys"], properties: {
  revision: SHA,
  keys: { type: "array", items: { type: "object", required: ["name", "file"], properties: { name: TEXT, file: TEXT } } },
} } as const;
export const secretsCheckResponse = { type: "object", required: ["revision", "ok", "files"], properties: {
  revision: SHA,
  ok: { type: "boolean" },
  files: { type: "array", items: { type: "object", required: ["file", "path", "keys", "encrypted", "decryptable", "problem"], properties: {
    file: TEXT, path: TEXT, keys: { type: "integer" }, encrypted: { type: "boolean" }, decryptable: { type: "boolean" }, problem: { type: ["string", "null"] },
  } } },
} } as const;
export const secretsExpiryResponse = { type: "object", required: ["revision", "ok", "withinDays", "keys", "withoutExpiry"], properties: {
  revision: SHA,
  ok: { type: "boolean" },
  withinDays: { type: "integer" },
  keys: { type: "array", items: { type: "object", required: ["name", "file", "expires", "daysLeft", "state"], properties: {
    name: TEXT, file: TEXT, expires: TEXT, daysLeft: { type: "integer" }, state: { type: "string", enum: ["expired", "soon", "ok"] },
  } } },
  withoutExpiry: { type: "integer" },
} } as const;
export const secretsWriteResponse = { type: "object", required: ["target", "commit"], properties: { target: TEXT, commit: TEXT } } as const;
const TARGET = { ...TEXT, minLength: 3, maxLength: 240, description: "<file-alias>/<key>[/<key>...], e.g. app/db/password" } as const;
// Not required in the schema: clients add confirm: true once the owner confirmed; the handler insists on it.
const CONFIRM = { type: "boolean", description: "Must be true" } as const;

const fail = (status: number, error: string) => Response.json({ error }, { status });

type Handler = (ctx: ProcedureContext) => Promise<unknown>;

/**
 * The procedures. Without a store (the catalog's schema-only build) every handler refuses: the plugin is
 * never enabled without settings.
 */
export function secretsProcedures(store?: SecretsStore) {
  let writing = false;

  /** The checks every call passes before it touches the store; refusals are audited when a sink exists. */
  const guarded = (procedure: string, run: (ctx: ProcedureContext & { caller: string; audit: (row: AuditRow) => Promise<void> }) => Promise<unknown>): Handler =>
    async (ctx) => {
      const refuse = async (status: number, error: string, target?: string) => {
        await ctx.audit?.({ procedure, caller: ctx.caller ?? null, peer: ctx.peer, ...(target ? { target } : {}), outcome: "refused", reason: error }).catch(() => {});
        return fail(status, error);
      };
      if (!ctx.caller) return refuse(403, "secrets needs an hx host that checks the owner with a fresh whois on every call");
      if (!ctx.audit) return fail(503, "This host has no audit sink; nothing was read or changed");
      if (!store) return refuse(503, "secrets is not configured on this host");
      const audit = ctx.audit;
      return run({ ...ctx, caller: ctx.caller, audit });
    };

  const read = (procedure: string, work: (ctx: ProcedureContext) => Promise<unknown>): Handler => guarded(procedure, async (ctx) => {
    let result: unknown;
    try { result = await work(ctx); }
    catch (error) {
      const problem = error instanceof SecretsProblem ? error : new SecretsProblem(503, "Secret store unavailable");
      await ctx.audit({ procedure, caller: ctx.caller, peer: ctx.peer, outcome: "failed", reason: problem.message }).catch(() => {});
      return fail(problem.status, problem.message);
    }
    try { await ctx.audit({ procedure, caller: ctx.caller, peer: ctx.peer, outcome: "served" }); }
    catch { return fail(503, "The read could not be audited; nothing returned"); }
    return result;
  });

  const write = (action: "set" | "rm"): Handler => guarded(`secrets.${action}`, async (ctx) => {
    const procedure = `secrets.${action}`;
    const refuse = async (status: number, error: string, target?: string) => {
      await ctx.audit({ procedure, caller: ctx.caller, peer: ctx.peer, ...(target ? { target } : {}), outcome: "refused", reason: error }).catch(() => {});
      return fail(status, error);
    };
    // The body may hold a value: nothing from it reaches an error, a log or an audit row except a valid target.
    if (ctx.request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") return refuse(400, "Expected a JSON body");
    let body: unknown;
    try { body = await ctx.request.json(); } catch { return refuse(400, "Expected a JSON body"); }
    if (!isObject(body)) return refuse(400, "Expected a JSON object");
    const allowed = action === "set" ? ["target", "value", "confirm"] : ["target", "confirm"];
    if (Object.keys(body).some(k => !allowed.includes(k))) return refuse(400, `Expected only ${allowed.join(", ")}`);
    const target = secretTarget(body.target);
    if (!target) return refuse(400, "Expected target as <file-alias>/<key>[/<key>...]");
    if (body.confirm !== true) return refuse(409, "Expected confirm: true", target.target);
    let value: string | undefined;
    if (action === "set") {
      if (!secretValue(body.value)) return refuse(400, `Expected a non-empty value of at most ${MAX_VALUE_BYTES} UTF-8 bytes without NUL`, target.target);
      value = body.value;
    }
    if (writing) return refuse(409, "Another secrets write is in progress on this host; nothing changed", target.target);
    writing = true;
    try {
      const row = { procedure, caller: ctx.caller, peer: ctx.peer, target: target.target };
      try { await ctx.audit({ ...row, outcome: "attempted" }); }
      catch { return fail(503, "The write could not be audited; nothing changed"); }
      let commit: string;
      try { ({ commit } = await store!.mutate(action, target, value)); }
      catch (error) {
        const problem = error instanceof SecretsProblem ? error : new SecretsProblem(503, "Secret store unavailable; run secrets list before retrying");
        await ctx.audit({ ...row, outcome: "failed", reason: problem.message }).catch(() => {});
        return fail(problem.status, problem.message);
      }
      // Published: a failed row here cannot undo the commit, and the attempted row already names it.
      await ctx.audit({ ...row, outcome: "published", commit }).catch(() => {});
      return { target: target.target, commit };
    } finally { writing = false; }
  });

  return defineModule("secrets", [
    {
      action: "list",
      summary: "List secret names (never values) at the remote branch's current commit",
      method: "GET",
      path: "/secrets",
      hx: { readOnly: true, scope: "read", ...access },
      query: { file: { ...TEXT, description: "Only this file alias" } },
      response: secretsListResponse,
      handler: read("secrets.list", async ({ url }) => {
        const files = url.searchParams.getAll("file");
        if (files.length > 1 || (files[0] !== undefined && !ALIAS.test(files[0]))) throw new SecretsProblem(400, "Expected one file alias");
        return store!.list(files[0]);
      }),
    },
    {
      action: "check",
      summary: "Check every configured file: on the remote branch, fully encrypted, decryptable with this host's age key",
      method: "GET",
      path: "/secrets/check",
      hx: { readOnly: true, scope: "read", ...access },
      response: secretsCheckResponse,
      handler: read("secrets.check", async () => store!.check()),
    },
    {
      action: "expiry",
      summary: "Check expiry dates kept beside secrets (metadata only, nothing is decrypted): expired or due within --within days",
      method: "GET",
      path: "/secrets/expiry",
      hx: { readOnly: true, scope: "read", ...access },
      query: { within: { type: "integer", minimum: 0, maximum: MAX_EXPIRY_WITHIN_DAYS, description: `Days ahead that count as due soon (default ${EXPIRY_WITHIN_DAYS})` } },
      response: secretsExpiryResponse,
      handler: read("secrets.expiry", async ({ url }) => {
        const values = url.searchParams.getAll("within");
        if (values.length > 1) throw new SecretsProblem(400, "Expected one within");
        const within = values[0] === undefined ? EXPIRY_WITHIN_DAYS : /^\d{1,3}$/.test(values[0]) ? Number(values[0]) : NaN;
        if (!(within <= MAX_EXPIRY_WITHIN_DAYS)) throw new SecretsProblem(400, `Expected within as whole days from 0 to ${MAX_EXPIRY_WITHIN_DAYS}`);
        return store!.expiry(within);
      }),
    },
    {
      action: "set",
      summary: "Set a secret from a value you hold (hidden prompt or stdin): one commit on the remote branch, audited",
      method: "POST",
      path: "/secrets/set",
      hx: { readOnly: false, scope: "actions", confirm: true, ...access },
      body: { type: "object", required: ["target", "value"], additionalProperties: false, properties: {
        target: TARGET,
        value: { ...TEXT, minLength: 1, maxLength: MAX_VALUE_BYTES, writeOnly: true, description: "The secret; read from a hidden prompt or stdin, never an option" },
        confirm: CONFIRM,
      } },
      response: secretsWriteResponse,
      handler: write("set"),
    },
    {
      action: "rm",
      summary: "Remove a secret: one commit on the remote branch, audited",
      method: "POST",
      path: "/secrets/rm",
      hx: { readOnly: false, scope: "actions", confirm: true, ...access },
      body: { type: "object", required: ["target"], additionalProperties: false, properties: { target: TARGET, confirm: CONFIRM } },
      response: secretsWriteResponse,
      handler: write("rm"),
    },
  ]);
}

/** The plugin from validated settings and real (or injected) process access. No IO until a handler runs. */
export function secretsPlugin(settings: unknown, io: (settings: SecretsSettings) => StoreIO, now: () => number = Date.now,
  forward?: (node: string) => SecretsStore) {
  const config = secretsSettings(settings);
  if ("forwardTo" in config) {
    if (!forward) throw new Error("forwardTo is not available here");
    return secretsProcedures(forward(config.forwardTo));
  }
  return secretsProcedures(gitSopsStore(config, io(config), now));
}

// No `procedures` export: secrets has no defaults, so it never loads by file path. Enable the official plugin
// with explicit settings instead.
