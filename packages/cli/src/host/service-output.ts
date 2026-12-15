import { HxError } from "../discovery.ts";
import { shQuote } from "../remote.ts";
import type { Deps } from "../types.ts";
import type { ServiceOptions } from "./host-service.ts";

type Status = { installed: false } | {
  installed: true;
  managed: boolean;
  user: string;
  exec: string;
  enabled: "enabled" | "disabled";
  active: "active" | "inactive";
  autoUpdate: boolean;
};

export const displayCommand = (args: string[]) => args.map(shQuote).join(" ");

export function reportStatus(deps: Deps, json: boolean, view: Status) {
  if (json) deps.out(JSON.stringify(view) + "\n");
  else if (!view.installed) deps.out("hx-host is not installed (hx host install)\n");
  else deps.out(`hx-host${view.managed ? "" : " (not written by hx host install)"}\n  enabled  ${view.enabled}\n  active   ${view.active}\n  user     ${view.user}\n  command  ${view.exec}\n  updates  ${view.autoUpdate ? "automatic (hourly)" : "manual (hx update)"}\n`);
  return view.installed && view.active === "active" && view.enabled === "enabled" ? 0 : 3;
}

export function installPlan(deps: Deps, options: Extract<ServiceOptions, { action: "install" }>, user: string, command: string[], config: string, createUser = false) {
  deps.out(`${options.dryRun ? "Would install" : "Installing"} hx-host\n  user     ${user}${createUser ? " (create account)" : options.user ? " (confirmed)" : ""}\n  command  ${displayCommand([...command, "host", ...(options.config ? ["--config", options.config] : [])])}\n  config   ${options.config ?? config + " if present, else read-only preset"}\n  updates  ${options.autoUpdate ? "enable automatic signed updates (hourly)" : "unchanged"}\n`);
}

export function installed(deps: Deps, enabled: boolean, active: boolean) {
  deps.out(`hx-host ${enabled ? "enabled" : "disabled"}, ${active ? "active" : "inactive"}. Check with: hx host status\n`);
  return enabled && active ? 0 : 1;
}

export async function runAll(deps: Deps, commands: string[][], action: string) {
  for (const argv of commands) {
    const r = await deps.exec(argv);
    if (r.code !== 0) throw new HxError(`could not ${action} (exit ${r.code})${r.stderr.trim() ? "\n" + r.stderr.trim() : ""}`, 1);
  }
}

export async function removeHost(deps: Deps, options: Extract<ServiceOptions, { action: "uninstall" }>, commands: string[][]) {
  if (!commands.length) { deps.out("hx-host is not installed\n"); return 0; }
  if (!options.dryRun) await runAll(deps, commands, "uninstall hx-host");
  deps.out(`${options.dryRun ? "Would remove" : "Removed"} hx-host and its update schedule. ${options.purge ? "Purge host data and any account hx created." : "Keep host data and any account hx created (--purge removes them)."}\n`);
  return 0;
}
