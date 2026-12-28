// The real machine behind the power plugin: logind (busctl, loginctl), systemd inhibitors, ps, logger and
// systemd-run. Self-contained (node: and Bun only), so the plugin loads by file path on any light host.
import { spawnLines, type LineRunner } from "../disk/io.ts";
import type { PowerAction, PowerCheck, PowerCheckState, PowerCondition, PowerDeps } from "./index.ts";

/** Per-probe deadline. */
export const PROBE_TIMEOUT_MS = 5_000;
const IDLE_MS = 10 * 60_000;
const MAX_SESSIONS = 64;
const LOGIN1 = ["org.freedesktop.login1", "/org/freedesktop/login1", "org.freedesktop.login1.Manager"];
const CAN: Record<PowerAction, string> = { suspend: "CanSuspend", reboot: "CanReboot", poweroff: "CanPowerOff" };
const INHIBITS: Record<PowerAction, string> = { suspend: "sleep", reboot: "shutdown", poweroff: "shutdown" };
const TRANSFER = /^\s*(?:rsync|scp|sftp(?:-server)?|rclone)\s/;
const INTERNAL_SFTP = /^\s*sshd(?:-session)?\s+sshd(?:-session)?:.*@internal-sftp(?:\s|$)/;

export interface RealPowerOptions {
  run?: LineRunner;
  now?: () => number;
  token?: () => string;
  /** A fresh deadline for one probe. */
  deadline?: () => AbortSignal;
}

const result = (check: string, state: PowerCheckState, detail: string): PowerCheck => ({ check, state, detail });

/** One configured check. A command that fails, is missing or times out counts as busy: force may override it. */
export async function runCondition(check: PowerCondition, run: LineRunner, ps: string[], signal: AbortSignal): Promise<PowerCheck> {
  const lines = async (argv: string[]) => {
    const out: string[] = [];
    for await (const line of run(argv, signal)) out.push(line);
    return out;
  };
  if ("command" in check) {
    try { await lines(check.command); } catch { return result(check.name, "busy", `${check.name}: the check command did not succeed`); }
    return result(check.name, "idle", `${check.name}: the check command succeeded`);
  }
  try {
    const processes = await lines(ps);
    if (!processes.length) throw new Error("Empty process list");
    const pattern = new RegExp(check.process);
    return processes.some((line) => pattern.test(line.trimStart())) ? result(check.name, "busy", `${check.name}: a matching process is running`)
      : result(check.name, "idle", `${check.name}: no matching process`);
  } catch { return result(check.name, "unknown", `Could not inspect processes for ${check.name}`); }
}

export function realPowerDeps(options: RealPowerOptions = {}): PowerDeps {
  const run = options.run ?? spawnLines;
  const now = options.now ?? Date.now;
  const deadline = options.deadline ?? (() => AbortSignal.timeout(PROBE_TIMEOUT_MS));
  const exec = async (argv: string[], signal: AbortSignal): Promise<string[]> => {
    const lines: string[] = [];
    for await (const line of run(argv, signal)) lines.push(line);
    return lines;
  };
  const probe = async (name: string, inspect: (signal: AbortSignal) => Promise<PowerCheck>, fallback: PowerCheckState = "unknown"): Promise<PowerCheck> => {
    try { return await inspect(deadline()); } catch { return result(name, fallback, `Could not verify ${name.toLowerCase()}`); }
  };

  const logind = (action: PowerAction) => probe("Power support", async (signal) => {
    const answer = (await exec(["busctl", "call", ...LOGIN1, CAN[action]], signal)).join("\n").trim();
    if (!/^s "[a-z-]+"$/.test(answer)) throw new Error("Unrecognized logind answer");
    return answer === 's "yes"' ? result("Power support", "idle", `logind allows ${action}`)
      : result("Power support", "blocked", `logind does not allow ${action} (${answer.slice(3, -1)})`);
  }, "blocked"); // unverified support is never forced

  const inhibitors = (action: PowerAction) => probe("Inhibitors", async (signal) => {
    const locks: unknown = JSON.parse((await exec(["systemd-inhibit", "--list", "--json=short"], signal)).join("\n"));
    if (!Array.isArray(locks) || locks.some((lock) => typeof lock?.what !== "string" || typeof lock.mode !== "string")) throw new Error("Unrecognized inhibitors");
    const what = INHIBITS[action];
    const blocking = locks.filter((lock: { what: string; mode: string }) => lock.mode === "block" && lock.what.split(":").includes(what));
    return blocking.length ? result("Inhibitors", "blocked", `A blocking systemd ${what} inhibitor is active`)
      : result("Inhibitors", "idle", `No blocking systemd ${what} inhibitor`);
  });

  const sessions = () => probe("Local sessions", async (signal) => {
    const list: unknown = JSON.parse((await exec(["loginctl", "list-sessions", "--json=short"], signal)).join("\n"));
    if (!Array.isArray(list) || list.length > MAX_SESSIONS) throw new Error("Unrecognized session list");
    let activeRecently = false;
    for (const entry of list) {
      if (typeof entry?.class !== "string" || typeof entry.session !== "string" || !/^[a-zA-Z0-9]+$/.test(entry.session)) throw new Error("Unrecognized session");
      if (!/^user(?:$|-)/.test(entry.class)) continue;
      const properties = Object.fromEntries((await exec(["loginctl", "show-session", entry.session, "-p", "Remote", "-p", "IdleHint"], signal))
        .map((line) => line.split("=", 2)));
      if (properties.Remote === "yes") continue;
      if (properties.Remote !== "no" || !["yes", "no"].includes(properties.IdleHint ?? "")) throw new Error("Unrecognized idle hint");
      if (properties.IdleHint === "no") { activeRecently = true; continue; }
      const path = /^o "(\/org\/freedesktop\/login1\/session\/[a-zA-Z0-9_]+)"$/.exec((await exec(["busctl", "call", ...LOGIN1, "GetSession", "s", entry.session], signal)).join("\n"))?.[1];
      if (!path) throw new Error("Unrecognized session path");
      const since = /^t (\d+)$/.exec((await exec(["busctl", "get-property", "org.freedesktop.login1", path, "org.freedesktop.login1.Session", "IdleSinceHint"], signal)).join("\n"))?.[1];
      const age = now() - Number(since) / 1000;
      if (Number(since) <= 0 || !Number.isFinite(age) || age < 0) throw new Error("Unknown idle age");
      activeRecently ||= age < IDLE_MS;
    }
    return activeRecently ? result("Local sessions", "busy", "A local user session has less than ten minutes of confirmed idle time")
      : result("Local sessions", "idle", "No local session has recent activity");
  });

  const transfers = () => probe("File transfers", async (signal) => {
    const lines = await exec(["ps", "-ww", "-eo", "comm=,args="], signal);
    if (!lines.length) throw new Error("Empty process list");
    return lines.some((line) => TRANSFER.test(line) || INTERNAL_SFTP.test(line))
      ? result("File transfers", "busy", "A file transfer is active (rsync, SCP, SFTP or rclone)")
      : result("File transfers", "idle", "No rsync, SCP, SFTP or rclone process");
  });

  return {
    condition: (check) => runCondition(check, run, ["ps", "-ww", "-eo", "comm=,args="], deadline()),
    now,
    token: options.token ?? (() => crypto.randomUUID()),
    async inspect(action, otherWrites) {
      const [support, inhibit, local, transfer] = await Promise.all([logind(action), inhibitors(action), sessions(), transfers()]);
      const writes = otherWrites();
      return [support, inhibit, local,
        writes ? result("hx operations", "busy", "Another hx host write is active") : result("hx operations", "idle", "No other hx host write"),
        transfer];
    },
    audit: async (intent) => { await exec(["logger", "--socket-errors=on", "-t", "hx-power", "--", JSON.stringify(intent)], deadline()); },
    // AccuracySec keeps a short delay short: the timer default would allow up to a minute of slack.
    schedule: async (action, delaySeconds) => {
      await exec(["systemd-run", `--unit=hx-power-${action}`, "--collect", `--on-active=${delaySeconds}s`, "--timer-property=AccuracySec=100ms",
        "systemctl", "--check-inhibitors=yes", action], deadline());
    },
  };
}
