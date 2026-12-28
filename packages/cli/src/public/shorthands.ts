// Short forms of official plugin commands. Syntax only: the result goes to the normal plugin dispatch, so the
// host's schema still validates every flag and a write still asks for confirmation.
import type { Top } from "../args.ts";
import { logsArgs, svcArgs } from "../shorthand.ts";
import { HxError } from "../tailnet-inventory.ts";

export interface Shorthand {
  top: Top;
  /** Without @node, this device answers when it serves the command (else the one node that does). */
  preferSelf?: true;
}

export const SHORTHAND_USAGE = [
  "hx [@<node>] logs <unit> [-f] [-n 200] [--since 1h]",
  "hx [@<node>] svc status|start|stop|restart <unit> | svc list [pattern]",
  "hx [@<node>|@all] disk [--all]",
  "hx [@<node>] audit [--since 24h]",
  "hx [@<node>|@all] specs [--diff] [--section <name>]",
  "hx [@all] health [--json]",
  "hx [@<node>] inbox add <text> | - | --file <path> [--title <title>]",
];

/** `add "text"`, `add -` and `add --file <path>` as the plugin's `add --text` and `upload --file`. */
function inboxAdd(args: string[]): string[] {
  const flags: string[] = [];
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) words.push(arg);
    else {
      flags.push(arg);
      if (["--text", "--title", "--id", "--file", "--name"].includes(arg) && args[i + 1] !== undefined) flags.push(args[++i]!);
    }
  }
  const has = (name: string) => flags.some((f) => f === name || f.startsWith(`${name}=`));
  if (words.length > 1 || words.length && (has("--text") || has("--file"))) {
    throw new HxError('inbox add takes one text (quote it), "-" for stdin, or --file <path>', 2);
  }
  return [has("--file") ? "upload" : "add", ...words.map((word) => `--text=${word}`), ...flags];
}

export function expand(top: Top): Shorthand {
  const [word] = top.rest;
  let args = top.rest.slice(1);
  const to = (rest: string[], selector = top.selector): Top => ({ ...top, selector, rest });
  // Only for a bare flag list: `hx disk`, `hx specs`, `hx audit --since 1h`, `hx specs --section cpu`.
  const flagsOnly = !args[0] || args[0].startsWith("-");
  switch (word) {
    case "disk":
      return flagsOnly && !top.globals.help ? { top: to(["disk", "usage", ...args]), preferSelf: true } : { top };
    case "audit":
      return flagsOnly && !(top.globals.help && !args.length) ? { top: to(["audit", "list", ...args]), preferSelf: true } : { top };
    case "specs":
      return flagsOnly && !(top.globals.help && !args.length) ? { top: to(["specs", "collect", ...args]), preferSelf: true } : { top };
    case "inbox":
      return args[0] === "add" && !top.globals.help ? { top: to(["inbox", ...inboxAdd(args.slice(1))]) } : { top };
    case "logs":
    case "svc": {
      const inline = args[0]?.startsWith("@") && args[0].length > 1 ? args[0].slice(1) : undefined;
      if (inline) {
        if (top.selector) throw new HxError("specify only one node selector", 2);
        args = args.slice(1);
      }
      const selector = inline ?? top.selector;
      if (!args.length) return { top: to([word], selector) };
      const [action, ...flags] = args;
      return { top: to([word, ...(word === "logs" ? logsArgs(args) : svcArgs(action!, flags))], selector) };
    }
    default:
      return { top };
  }
}
