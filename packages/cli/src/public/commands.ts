// Commands of your own: `commands` in the client config maps a name to a trusted local file that exports
// `commands` (@hx-exec/sdk). Nothing is imported until one of them is called or listed by `hx help`.
import type { Command } from "@hx-exec/sdk";
import { stat } from "node:fs/promises";
import type { Top } from "../args.ts";
import { provideSdk } from "../host/config.ts";
import { HxError } from "../tailnet-inventory.ts";
import type { Deps } from "../types.ts";
import { readClientConfig } from "./login.ts";

const valid = (c: Command) => c && typeof c.name === "string" && typeof c.summary === "string" && typeof c.run === "function" &&
  (c.usage === undefined || typeof c.usage === "string") && (c.nodes === undefined || typeof c.nodes === "boolean");

async function load(name: string, file: string): Promise<Command> {
  const fail = (why: string) => new HxError(`command "${name}" (${file}): ${why}`, 2);
  // A regular file, so an entry can never select a package or URL.
  if (!(await stat(file).catch(() => undefined))?.isFile()) throw fail("expected a local file");
  provideSdk();
  let exported: { commands?: unknown };
  try { exported = await import(file); }
  catch { throw fail("import failed, check the file's syntax and local dependencies"); }
  if (!Array.isArray(exported.commands) || !exported.commands.every(valid)) throw fail("expected a named commands export from defineCommands");
  const command = (exported.commands as Command[]).find((c) => c.name === name);
  if (!command) throw fail("the file exports no command of that name");
  return command;
}

/** Your command names, without importing anything. A broken config has none; whoever needs its values reports it. */
export async function privateNames(deps: Deps): Promise<string[]> {
  return readClientConfig(deps).then((c) => Object.keys(c.commands).sort(), () => []);
}

/** Run `hx [@<node>] <name>` when the config names it; undefined when it does not, or only without a selector. */
export async function runPrivate(argv: string[], top: Top, deps: Deps): Promise<number | undefined> {
  const name = top.rest[0]!;
  const commands = await readClientConfig(deps).then((c) => c.commands, () => ({}) as Record<string, string>);
  if (!Object.hasOwn(commands, name)) return undefined;
  const command = await load(name, commands[name]!);
  if (top.selector && !command.nodes) return undefined;
  if (top.globals.help && command.usage !== undefined) {
    deps.out(`usage: ${command.usage}\n  ${command.summary}\n`);
    return 0;
  }
  return await command.run({ argv, args: top.rest.slice(1), ...(top.selector ? { node: top.selector } : {}),
    json: top.globals.json, yes: top.globals.yes, signal: deps.signal, out: deps.out, err: deps.err }) ?? 0;
}

/** The `hx help` section: one line each, and why a command cannot run. */
export async function privateHelp(deps: Deps, builtin: readonly string[]): Promise<string> {
  let commands: Record<string, string>;
  try { ({ commands } = await readClientConfig(deps)); }
  catch (e) { return `\nyour commands: ${(e as Error).message}\n`; }
  const names = Object.keys(commands).sort();
  const width = Math.max(11, ...names.map((name) => name.length));
  const rows = await Promise.all(names.map(async (name) => {
    const summary = builtin.includes(name) ? "not used: hx has a built-in command of that name"
      : await load(name, commands[name]!).then((c) => c.summary, (e) => `cannot load: ${(e as Error).message}`);
    return `  ${name.padEnd(width)} ${summary}`;
  }));
  return rows.length ? `\nyour commands:\n${rows.join("\n")}\n` : "";
}
