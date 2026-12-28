// Plugin `power`: suspend, reboot or power off this machine through logind, as a previewed, one-time-token write.
// power.plan inspects and hands out a token; power.apply rechecks, audits, then schedules the action a few seconds
// out with systemd-run, so the reply reaches the caller before the machine goes away.
import { defineModule } from "@hx-exec/sdk";
import { realPowerDeps } from "./io.ts";

export const POWER_ACTIONS = ["suspend", "reboot", "poweroff"] as const;
export type PowerAction = (typeof POWER_ACTIONS)[number];

export type PowerCheckState = "idle" | "busy" | "unknown" | "blocked";
export interface PowerCheck { check: string; state: PowerCheckState; detail: string }

export interface PowerIntent { procedure: "power.apply"; node: string; peer: string; action: PowerAction; force: boolean; checks: PowerCheck[] }

/** An extra idle check: `command` is idle when it exits 0; `process` is busy while a command line matches it. */
export type PowerCondition = { name: string; command: string[] } | { name: string; process: string };

export interface PowerDeps {
  /** Run one configured check, bounded; never throws. */
  condition?(check: PowerCondition): Promise<PowerCheck>;
  /** Milliseconds since the epoch. */
  now(): number;
  /** A fresh unguessable token. */
  token(): string;
  /** Every generic check for this action; each one bounded, a failed probe reported as "unknown" (never thrown). */
  inspect(action: PowerAction, otherWrites: () => number): Promise<PowerCheck[]>;
  /** Record the intent durably (syslog); throws when it could not. */
  audit(intent: PowerIntent): Promise<void>;
  /** Start the action `delaySeconds` from now; throws when scheduling could not be verified. */
  schedule(action: PowerAction, delaySeconds: number): Promise<void>;
}

export interface PowerSettings {
  /** Refuse every power action on this host. */
  protected: boolean;
  /** Actions this host allows; reboot and poweroff are opt-in. */
  actions: PowerAction[];
  /** Seconds between power.apply answering and the action starting. */
  delaySeconds: number;
  /** Idle checks beyond the built-in ones. */
  checks: PowerCondition[];
}

export const DEFAULT_POWER_SETTINGS: Readonly<PowerSettings> = Object.freeze({ protected: false, actions: ["suspend" as PowerAction], delaySeconds: 3, checks: [] });
const SETTING_KEYS = ["protected", "actions", "delaySeconds", "checks"];

const text = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 4096 && !v.includes("\0");

function condition(value: unknown): PowerCondition {
  const bad = () => new Error('checks: each entry is {name, command: ["/absolute/program", ...]} or {name, process: "<regex>"}');
  if (!value || typeof value !== "object" || Array.isArray(value)) throw bad();
  const { name, command, process, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length || !text(name) || (command === undefined) === (process === undefined)) throw bad();
  if (command !== undefined) {
    if (!Array.isArray(command) || !command.every(text) || !command[0]?.startsWith("/")) throw bad();
    return { name, command: [...command] };
  }
  if (!text(process)) throw bad();
  try { new RegExp(process); } catch { throw new Error(`checks: "${name}" has an invalid regular expression`); }
  return { name, process };
}

/** Validate host-supplied settings (`{"settings": {"power": {...}}}`), filling in defaults. */
export function powerSettings(value: unknown): PowerSettings {
  if (value === undefined) return { ...DEFAULT_POWER_SETTINGS, actions: [...DEFAULT_POWER_SETTINGS.actions], checks: [] };
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected an object with protected, actions, delaySeconds or checks");
  const input = value as Record<string, unknown>;
  const unknownKey = Object.keys(input).find((key) => !SETTING_KEYS.includes(key));
  if (unknownKey !== undefined) throw new Error(`unknown key "${unknownKey}" (expected ${SETTING_KEYS.join(", ")})`);
  const settings = powerSettings(undefined);
  if (input.protected !== undefined) {
    if (typeof input.protected !== "boolean") throw new Error("protected must be a boolean");
    settings.protected = input.protected;
  }
  if (input.actions !== undefined) {
    const actions = input.actions;
    if (!Array.isArray(actions) || actions.some((a) => !POWER_ACTIONS.includes(a as PowerAction))) {
      throw new Error(`actions must be an array of ${POWER_ACTIONS.map((a) => `"${a}"`).join(", ")}`);
    }
    if (new Set(actions).size !== actions.length) throw new Error("actions must not repeat an action");
    settings.actions = actions as PowerAction[];
  }
  if (input.delaySeconds !== undefined) {
    const delay = input.delaySeconds;
    if (typeof delay !== "number" || !Number.isInteger(delay) || delay < 1 || delay > 300) throw new Error("delaySeconds must be an integer from 1 to 300");
    settings.delaySeconds = delay;
  }
  if (input.checks !== undefined) {
    if (!Array.isArray(input.checks) || input.checks.length > 32) throw new Error("checks must be an array of at most 32 entries");
    settings.checks = input.checks.map(condition);
  }
  return settings;
}

const PLAN_MS = 60_000;
const MAX_PLANS = 64;
const BOOL = { type: "boolean" } as const;
const TEXT = { type: "string" } as const;
const ACTION = { ...TEXT, enum: [...POWER_ACTIONS] } as const;
const planProperties = {
  node: TEXT,
  action: ACTION,
  force: BOOL,
  protected: BOOL,
  allowed: BOOL,
  checks: { type: "array", items: { type: "object", properties: { check: TEXT, state: { ...TEXT, enum: ["idle", "busy", "unknown", "blocked"] }, detail: TEXT },
    required: ["check", "state", "detail"] } },
  delaySeconds: { type: "integer" },
} as const;
const planRequired = Object.keys(planProperties);
export const powerPlanResponse = { type: "object", required: [...planRequired, "token"],
  properties: { ...planProperties, token: { type: ["string", "null"], description: "One-time token for power.apply, null when not allowed" } } } as const;
export const powerApplyResponse = { type: "object", required: [...planRequired, "scheduled"], properties: { ...planProperties, scheduled: BOOL } } as const;

type Plan = { peer: string; action: PowerAction; force: boolean; checks: PowerCheck[]; expiresAt: number };
const fail = (status: number, error: string) => Response.json({ error }, { status });
const allowedBy = (checks: PowerCheck[], force: boolean) => checks.every(({ state }) => state === "idle" || (force && state !== "blocked"));

export const powerPlugin = (deps: PowerDeps, settings?: unknown) =>
  powerProcedures(deps, settings, (action) => `Could not verify scheduling; check hx-power-${action}.timer before retrying`);

/** The plugin's procedures over one platform's deps; every platform serves this exact schema.
 * `unscheduled` is the 503 message when `deps.schedule` throws. */
export function powerProcedures(deps: PowerDeps, settings: unknown, unscheduled: (action: PowerAction) => string) {
  const config = powerSettings(settings);
  const plans = new Map<string, Plan>();
  let applying = false;
  /** Settings-level refusals: no probe runs when the host or the action is off. */
  const policy = (action: PowerAction): PowerCheck | undefined => config.protected
    ? { check: "Protected host", state: "blocked", detail: "This host is protected; power actions are disabled" }
    : !config.actions.includes(action)
      ? { check: "Allowed actions", state: "blocked", detail: `${action} is not enabled on this host (settings.power.actions)` }
      : undefined;
  const inspect = async (action: PowerAction, otherWrites: () => number) => {
    const [builtIn, extra] = await Promise.all([deps.inspect(action, otherWrites), Promise.all(config.checks.map(async check =>
      deps.condition ? deps.condition(check) : { check: check.name, state: "unknown" as const, detail: `Could not run ${check.name}` }))]);
    return [...builtIn, ...extra];
  };
  const reply = (node: string, action: PowerAction, force: boolean, checks: PowerCheck[]) => ({
    node, action, force, protected: config.protected, allowed: allowedBy(checks, force), checks, delaySeconds: config.delaySeconds,
  });

  return defineModule("power", [
    {
      action: "plan",
      summary: "Check whether this machine can suspend, reboot or power off now; pass the token to power.apply",
      method: "GET",
      path: "/power",
      hx: { readOnly: true, scope: "read" },
      query: {
        action: { ...ACTION, description: "suspend, reboot or poweroff (reboot and poweroff must be enabled in the host's power settings)" },
        force: { ...BOOL, description: "Allow the action despite busy or unverifiable checks (never a blocked one)" },
      },
      requiredQuery: ["action"],
      response: powerPlanResponse,
      handler: async ({ node, url, peer, otherWrites }) => {
        const actions = url.searchParams.getAll("action");
        if (actions.length !== 1 || !POWER_ACTIONS.includes(actions[0] as PowerAction)) return fail(400, `Expected one action: ${POWER_ACTIONS.join(", ")}`);
        const action = actions[0] as PowerAction;
        const forces = url.searchParams.getAll("force");
        if (forces.length > 1 || (forces[0] !== undefined && forces[0] !== "true" && forces[0] !== "false")) return fail(400, "Expected a boolean force");
        const force = forces[0] === "true";
        const refused = policy(action);
        const checks = refused ? [refused] : await inspect(action, otherWrites);
        const plan = reply(node, action, force, checks);
        if (!plan.allowed) return { ...plan, token: null };
        const now = deps.now();
        for (const [token, prior] of plans) if (prior.expiresAt <= now) plans.delete(token);
        while (plans.size >= MAX_PLANS) plans.delete(plans.keys().next().value!);
        const token = deps.token();
        plans.set(token, { peer, action, force, checks, expiresAt: now + PLAN_MS });
        return { ...plan, token };
      },
    },
    {
      action: "apply",
      summary: "Run the action from a current power.plan token after a few seconds; audited to syslog as hx-power",
      method: "POST",
      path: "/power",
      hx: { readOnly: false, scope: "actions", confirm: true, confirmToken: "token" },
      body: { type: "object", required: ["confirm", "token"], additionalProperties: false, properties: {
        confirm: { ...BOOL, description: "Must be true" },
        token: { ...TEXT, description: "One-time token from power.plan (carries its action and force)" },
      } },
      response: powerApplyResponse,
      handler: async ({ node, request, peer, otherWrites }) => {
        if (config.protected) return fail(403, "This host is protected");
        if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") return fail(400, "Expected a JSON body");
        const input: unknown = await request.json().catch(() => null);
        if (!input || typeof input !== "object" || Array.isArray(input)) return fail(400, "Expected {confirm: true, token}");
        const body = input as Record<string, unknown>;
        if (Object.keys(body).some((key) => key !== "confirm" && key !== "token") || typeof body.token !== "string") return fail(400, "Expected {confirm: true, token} with a token from power.plan");
        if (body.confirm !== true) return fail(409, "Expected confirm: true");
        const plan = plans.get(body.token);
        if (!plan || plan.peer !== peer || plan.expiresAt <= deps.now()) return fail(409, "Missing or expired power plan; run power.plan again");
        if (!config.actions.includes(plan.action)) return fail(403, `${plan.action} is not enabled on this host`);
        if (applying) return fail(409, "A power action is already being scheduled");
        plans.delete(body.token);
        applying = true;
        try {
          const checks = await inspect(plan.action, otherWrites);
          if (plan.expiresAt <= deps.now()) return fail(409, "Power plan expired during recheck; run power.plan again");
          if (!allowedBy(checks, plan.force)) {
            return fail(409, `${plan.action} refused: ${checks.filter(({ state }) => state !== "idle").map(({ detail }) => detail).join("; ")}`);
          }
          if (JSON.stringify(checks) !== JSON.stringify(plan.checks)) return fail(409, "Power checks changed; run power.plan again");
          try { await deps.audit({ procedure: "power.apply", node, peer, action: plan.action, force: plan.force, checks }); }
          catch { return fail(503, "Power intent could not be audited; nothing scheduled"); }
          if (!plan.force && otherWrites()) return fail(409, `${plan.action} refused: another hx host write started`);
          try { await deps.schedule(plan.action, config.delaySeconds); }
          catch { return fail(503, unscheduled(plan.action)); }
          return { ...reply(node, plan.action, plan.force, checks), scheduled: true };
        } finally { applying = false; }
      },
    },
  ]);
}

/** Loading this file by path (`{"modules": [".../power/index.ts"]}`) serves the plugin on the real machine, suspend only. */
export const procedures = powerPlugin(realPowerDeps());
