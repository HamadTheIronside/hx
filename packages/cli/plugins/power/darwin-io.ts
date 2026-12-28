// The real Mac behind the power plugin: pmset, ioreg, ps, osascript and BSD logger, with the action started by a detached
// shell that outlives the reply. Self-contained (node: and Bun only), and nothing runs until a procedure does.
import { spawn } from "node:child_process";
import { spawnLines, type LineRunner } from "../disk/io.ts";
import type { PowerAction, PowerCheck, PowerCheckState, PowerDeps } from "./index.ts";
import { PROBE_TIMEOUT_MS, runCondition } from "./io.ts";
import { AUTOMATION_REFUSED, automationSupport, darwinScheduleArgv, fileTransfers, localActivity, result, sleepAssertions, sleepSupport,
  SYSTEM_EVENTS_PROBE } from "./darwin.ts";

export interface RealDarwinPowerOptions {
  run?: LineRunner;
  now?: () => number;
  token?: () => string;
  /** A fresh deadline for one probe. */
  deadline?: () => AbortSignal;
  /** Start a process in its own session, not waited for; resolves once it has started, throws when it could not. */
  detach?: (argv: string[]) => Promise<void>;
}

const detachProcess = (argv: string[]) => new Promise<void>((resolve, reject) => {
  const child = spawn(argv[0]!, argv.slice(1), { detached: true, stdio: "ignore" });
  child.once("error", reject);
  child.once("spawn", () => { child.unref(); resolve(); });
});

export function realDarwinPowerDeps(options: RealDarwinPowerOptions = {}): PowerDeps {
  const run = options.run ?? spawnLines;
  const deadline = options.deadline ?? (() => AbortSignal.timeout(PROBE_TIMEOUT_MS));
  const detach = options.detach ?? detachProcess;
  const exec = async (argv: string[], signal: AbortSignal): Promise<string[]> => {
    const lines: string[] = [];
    for await (const line of run(argv, signal)) lines.push(line);
    return lines;
  };
  const probe = async (name: string, inspect: (signal: AbortSignal) => Promise<PowerCheck>, fallback: PowerCheckState = "unknown",
    detail = `Could not verify ${name.toLowerCase()}`): Promise<PowerCheck> => {
    try { return await inspect(deadline()); } catch { return result(name, fallback, detail); }
  };
  // Unverified support is never forced.
  const support = (action: PowerAction) => action === "suspend"
    ? probe("Power support", async (signal) => sleepSupport((await exec(["/usr/bin/pmset", "-g"], signal)).join("\n")), "blocked")
    : probe("Power support", async (signal) => automationSupport(action, (await exec(SYSTEM_EVENTS_PROBE, signal)).join("\n")), "blocked", AUTOMATION_REFUSED);

  return {
    condition: (check) => runCondition(check, run, ["/bin/ps", "-ww", "-axo", "args="], deadline()),
    now: options.now ?? Date.now,
    token: options.token ?? (() => crypto.randomUUID()),
    async inspect(action, otherWrites) {
      const [supported, assertions, local, transfer] = await Promise.all([
        support(action),
        probe("Sleep assertions", async (signal) => sleepAssertions((await exec(["/usr/bin/pmset", "-g", "assertions"], signal)).join("\n"))),
        probe("Local sessions", async (signal) => localActivity((await exec(["/usr/sbin/ioreg", "-c", "IOHIDSystem", "-r", "-d", "1", "-k", "HIDIdleTime"], signal)).join("\n"))),
        probe("File transfers", async (signal) => fileTransfers(await exec(["/bin/ps", "-ww", "-axo", "args="], signal))),
      ]);
      const writes = otherWrites();
      return [supported, assertions, local,
        writes ? result("hx operations", "busy", "Another hx host write is active") : result("hx operations", "idle", "No other hx host write"),
        transfer];
    },
    audit: async (intent) => { await exec(["/usr/bin/logger", "-t", "hx-power", "--", JSON.stringify(intent)], deadline()); },
    schedule: (action, delaySeconds) => detach(darwinScheduleArgv(action, delaySeconds)),
  };
}
