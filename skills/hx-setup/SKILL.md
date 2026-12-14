---
name: hx-setup
description: Set up and operate hx, one CLI for every node on a tailnet - install it, run hosts, enable plugins, write modules, call commands on one node or all, use it over MCP, update it and troubleshoot it. Every command, flag, plugin and version is discovered live from hx itself. Use when someone asks to install, configure, operate, extend or debug hx.
---

# hx

This skill holds no facts about hx's commands, flags, plugins, settings or versions. hx describes itself: ask it every time, and trust its answer over memory, this file or other docs.

## Discover

| To learn | Ask hx |
| --- | --- |
| Everything it can do, short forms included | `hx help` |
| A command's usage and details | `hx help <command>` or `hx <command> --help` |
| This build's version | `hx version` |
| Who you are on the tailnet | `hx auth` |
| The nodes, their host status, versions and modules | `hx nodes` |
| What one node serves | `hx @<node>`, or one module: `hx @<node> <module>` |
| One action's flags, without calling it | `hx <module> <action> --help` |
| The plugins in this build, their state and risk | `hx plugin list` |
| One plugin's commands, flags, settings and how to enable it | `hx plugin show <name>` |
| The tools an MCP client gets | list the tools of the running MCP server; `hx help mcp` explains its filters |

Add `--json` when you parse output. If a command or flag you expect is missing, it does not exist in this build: say so rather than guess.

## Guardrails

- **Discover before acting.** Find the node, the action and its flags with the commands above before calling anything.
- **Confirm every change.** An action's help says when it changes state. Show the user the exact command and the nodes it reaches, and add `--yes` only after they approve that change. Prefer one `@<node>` over `@all` for writes.
- **Confirm risky plugins.** `hx plugin list` and `hx plugin show` give each plugin's risk. Anything but read-only needs the user's explicit OK, after they have seen what `hx plugin show` says it allows.
- **Confirm system changes.** Show every `sudo` command and every host config edit before running it.
- **Never bypass an allowlist.** When a host refuses because a target is not allowed, report it. Widen settings, admitted logins or the plugin list only when the user asks for that exact change, and never reach the same result another way (a shell on the node, a different tool).
- **Secrets stay secret.** Never print, echo, log or store a secret value, and never put one in an argument, environment variable, file or chat. Help marks such fields as write-only, read from a hidden prompt or stdin: give the user the command and let them enter the value themselves.
- **A write is never retried.** If hx says the outcome is uncertain, read the state back before anything else.

## Set up

1. **Install.** If `hx` is missing, follow the install section of the README at <https://github.com/HamadTheIronside/hx>. Then run `hx version`.
2. **Join the tailnet.** Read `hx help init`, run its dry run, show the user the steps, then run it.
3. **Run a host.** `hx help host` says which config file a host reads, what the file holds and how to run the host at boot. Check the config before serving it, dry-run the install, and check the host's status afterwards.
4. **Enable plugins.** Use `hx plugin list` to see them, `hx plugin show <name>` for each one the user wants, then enable it within the guardrails. Put any settings it needs in the config file `hx help host` names, check the config, then restart the host.
5. **Write a module.** `hx help host` names the SDK package. Read its types and README, write the module, list it in the host config, check the config, restart, then read the new action's `--help` from another device before calling it.
6. **Verify.** `hx nodes` shows the host as ok, and `hx @<node>` lists what you expect. If `hx help` lists a fleet health command, run it.

## Use

1. **Find it:** `hx nodes`, then `hx @<node>`, then `hx <module> <action> --help`.
2. **Pick the scope:** `@<node>` for one node, `@all` for every node serving the action, or no `@` for this device or the only node serving it. `hx help` explains each.
3. **Read freely:** read-only actions need no confirmation.
4. **Change carefully:** follow the guardrails, then read the state back.
5. **Updates:** read `hx help update`. Check the status and do a dry run first, ask before installing, and know the rollback command before you need it.
6. **MCP:** read `hx help mcp`. Start with its most restrictive filter. Turn on options that widen access, such as a remote shell or secret writes, only on the user's explicit request. A write tool still needs the user's approval.

## Troubleshoot

- Read the whole error: hx says what failed and usually what to check next.
- `hx auth` shows who you are. `hx nodes`, then `hx host status` on the node, show whether the host is up. The check in `hx help host` validates the config.
- A change that does nothing usually means the host was not restarted, or the edited file is not the one the running host reads. `hx help host` says which file that is.
- A refusal means the caller, the plugin or the target is not allowed. Report it, and see the guardrails.
- If that is not enough, read the docs linked from the README. Where they differ, this build's help wins.
