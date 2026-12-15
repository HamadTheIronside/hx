// Plugin `power` on macOS: the same plan/apply procedures as Linux. Suspend is `pmset sleepnow`; reboot and poweroff ask
// System Events to restart or shut down, which needs a one-time Automation consent for hx and which an app with unsaved
// work can still cancel. The parsers here read pmset, ioreg and ps output; darwin-io.ts runs them.
import { powerProcedures, type PowerAction, type PowerCheck, type PowerCheckState, type PowerDeps } from "./index.ts";

export const powerDarwinPlugin = (deps: PowerDeps, settings?: unknown) =>
  powerProcedures(deps, settings, (action) => `Could not start the delayed ${action}; nothing is scheduled`);

const SYSTEM_EVENTS: Record<Exclude<PowerAction, "suspend">, string> = { reboot: "restart", poweroff: "shut down" };

/** The program that performs `action` right away. */
export function darwinActionArgv(action: PowerAction): string[] {
  return action === "suspend" ? ["/usr/bin/pmset", "sleepnow"]
    : ["/usr/bin/osascript", "-e", `tell application "System Events" to ${SYSTEM_EVENTS[action]}`];
}

/** A shell that waits `delaySeconds`, then becomes the action; arguments stay positional, never interpolated. */
export function darwinScheduleArgv(action: PowerAction, delaySeconds: number): string[] {
  return ["/bin/sh", "-c", 'sleep "$1"; shift; exec "$@"', "hx-power", String(delaySeconds), ...darwinActionArgv(action)];
}

/** A harmless System Events request: it answers only when hx may send it Apple events. */
export const SYSTEM_EVENTS_PROBE = ["/usr/bin/osascript", "-e", 'tell application "System Events" to get name'];

export const result = (check: string, state: PowerCheckState, detail: string): PowerCheck => ({ check, state, detail });

/** `pmset -g`: sleep is off for everyone after `pmset disablesleep 1`. */
export function sleepSupport(pmset: string): PowerCheck {
  if (!/^\s*(?:System-wide power settings|Currently in use):/m.test(pmset)) throw new Error("Unrecognized pmset settings");
  return /^\s*SleepDisabled\s+1\b/m.test(pmset)
    ? result("Power support", "blocked", "Sleep is disabled on this Mac (pmset disablesleep)")
    : result("Power support", "idle", "pmset can put this Mac to sleep");
}

/** The answer to {@link SYSTEM_EVENTS_PROBE}. */
export function automationSupport(action: Exclude<PowerAction, "suspend">, answer: string): PowerCheck {
  if (answer.trim() !== "System Events") throw new Error("Unrecognized System Events answer");
  return result("Power support", "idle", `System Events accepts a ${SYSTEM_EVENTS[action]} from hx; an app with unsaved work can still cancel it`);
}

export const AUTOMATION_REFUSED = "System Events did not answer hx: allow hx under System Settings > Privacy & Security > Automation, then plan again";

const PREVENTING = new Set(["PreventUserIdleSystemSleep", "PreventSystemSleep"]);

/** `pmset -g assertions`: processes asking to keep the Mac awake (caffeinate, playback, a download). powerd's own
 * "prevent sleep while display is on" assertion is configuration, not activity. */
export function sleepAssertions(text: string): PowerCheck {
  if (!/^Assertion status system-wide:/m.test(text)) throw new Error("Unrecognized pmset assertions");
  const owners = new Set<string>();
  const section = text.split(/^Listed by owning process:\s*$/m)[1]?.split(/^\S/m)[0] ?? "";
  for (const line of section.split("\n")) {
    const m = /^\s*pid \d+\((.+?)\): \[[^\]]*\] .*?\b(\w+) named: /.exec(line);
    if (m && PREVENTING.has(m[2]!) && m[1] !== "powerd") owners.add(m[1]!);
  }
  return owners.size
    ? result("Sleep assertions", "busy", `A process is keeping this Mac awake (${[...owners].sort().join(", ")})`)
    : result("Sleep assertions", "idle", "No process is keeping this Mac awake");
}

const IDLE_NS = 10 * 60 * 1e9;

/** `ioreg -c IOHIDSystem -r -d 1 -k HIDIdleTime`: nanoseconds since the last local keyboard, mouse or trackpad input. */
export function localActivity(text: string): PowerCheck {
  const ns = /"HIDIdleTime" = (\d+)/.exec(text)?.[1];
  if (ns === undefined) throw new Error("No HIDIdleTime");
  return Number(ns) < IDLE_NS
    ? result("Local sessions", "busy", "This Mac had keyboard or mouse input in the last ten minutes")
    : result("Local sessions", "idle", "No keyboard or mouse input for ten minutes");
}

const TRANSFER = /^\s*(?:\S*\/)?(?:rsync|scp|sftp|sftp-server|rclone)(?:\s|$)/;
const INTERNAL_SFTP = /^\s*sshd(?:-session)?:.*@internal-sftp(?:\s|$)/;

/** `ps -ww -axo args=`: one command line per process; macOS names programs by path. */
export function fileTransfers(lines: string[]): PowerCheck {
  if (!lines.length) throw new Error("Empty process list");
  return lines.some((line) => TRANSFER.test(line) || INTERNAL_SFTP.test(line))
    ? result("File transfers", "busy", "A file transfer is active (rsync, SCP, SFTP or rclone)")
    : result("File transfers", "idle", "No rsync, SCP, SFTP or rclone process");
}
