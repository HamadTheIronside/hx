// Short forms of official plugin commands. Syntax only: the result goes to the normal module dispatch, so the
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
  "hx [@<node>|@all] specs --diff [--section <name>]",
  "hx [@all] health [--json]",
];

export function expand(top: Top): Shorthand {
  const [word] = top.rest;
  let args = top.rest.slice(1);
  const to = (rest: string[], selector = top.selector): Top => ({ ...top, selector, rest });
  // Only for a bare flag list: `hx disk`, `hx audit --since 1h`, `hx specs --section cpu`.
  const flagsOnly = !args[0] || args[0].startsWith("-");
  switch (word) {
    case "disk":
      return flagsOnly && !top.globals.help ? { top: to(["disk", "usage", ...args]), preferSelf: true } : { top };
    case "audit":
      return flagsOnly && !(top.globals.help && !args.length) ? { top: to(["audit", "list", ...args]), preferSelf: true } : { top };
    case "specs":
      return args[0]?.startsWith("-") ? { top: to(["specs", "collect", ...args]), preferSelf: true } : { top };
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
