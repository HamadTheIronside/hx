---
name: hx-setup
description: Set up and operate hx, one CLI for every node on a tailnet - install it, run hosts, enable and write plugins, call commands on one node or all, use it over MCP, update it and troubleshoot it. Every command, flag, plugin and version is discovered live from hx itself. Use when someone asks to install, configure, operate, extend or debug hx.
---

# hx

This guide holds no facts about hx's commands, flags, plugins, settings or versions. hx describes itself: ask it every time, and trust its answer over memory, this file or other docs.

## Local setup without fleet access

If the user only wants a local install or rules out fleet access, stop after the local checks below. A fresh home directory still has access to system services. For an isolated trial, keep the system Tailscale socket and fleet network out of the sandbox.

1. Follow the [installer instructions](https://hamadtheironside.github.io/hx/install/) within the approved scope. Use the path the installer prints or add its directory to this shell’s `PATH`. Check `command -v hx` before using a bare command.
2. Run `hx version` and `hx help`. Inspect the local catalog with `hx plugin list` and `hx plugin show <name>` using a name from that list. For a host config check, read `hx help host` and use its validation mode only with trusted files. Validation loads modules.
3. Report which checks passed. Leave sign-in, host startup, discovery and remote verification untested. Even `hx <plugin> <action> --help` can contact the fleet to look up an action.

## Discover

| To learn | Ask hx |
| --- | --- |
| Everything it can do, short forms included | `hx help` |
| A command's usage and details | `hx help <command>` or `hx <command> --help` |
| This build's version | `hx version` |
| Who you are on the tailnet | `hx auth` |
| The nodes, their host status, versions and plugins | `hx nodes` |
| What one node serves | `hx @<node>`, or one plugin: `hx @<node> <plugin>` |
| One action’s flags via fleet discovery, without executing the action | `hx <plugin> <action> --help` |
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

1. **Agree the goal.** Ask which machines should serve commands, which should call them, and what the user wants to see or change there, unless they already said. Look at each machine without changing it: operating system, service manager, and whether hx and Tailscale are there.
2. **Install first.** If `hx` is missing on a machine that takes part, follow the install section of the [README](https://raw.githubusercontent.com/HamadTheIronside/hx/main/README.md), after the user's OK. Then run `hx version` and `hx help`, and plan the rest from what hx says, not from memory or from web pages.
3. **Join the tailnet.** If `hx auth` does not already show the user, read `hx help init`, run its dry run, show the user the steps, then run it. Signing in is the user's own step: give them the link.
4. **Run a host.** `hx help host` says which config file a host reads, what the file holds and how to run the host at boot. The file a user reads and the one root or the boot service reads can differ. Check the config before serving it, dry-run the install, and check the host's status afterwards. Installing needs root: `sudo` searches its own path, and the account the service runs as must be able to read hx, the config and your plugin files.
5. **Enable plugins.** Use `hx plugin list` to see them, `hx plugin show <name>` for each one the user wants, then enable it within the guardrails. Put any settings it needs in the config file `hx help host` names, check the config, then restart the host. Prefer an official plugin to one of your own. If an official plugin does not fit the machine, say why.
6. **Write a plugin** only for what no official plugin does. `hx help host` names the SDK package. Read the plugin-writing guide and the examples listed in [llms.txt](https://hamadtheironside.github.io/hx/llms.txt), write the plugin, list it under `modules` in the host config, check the config, restart, then read the new action's `--help` from another device before calling it.
7. **Dotfiles, only if asked.** If `hx help` lists `me`, read `hx help me` and `hx help init`. Ask the user for their repository, dry-run the init, show them the steps, then run it. GitHub sign-in is the user's choice: when they decline, report the step as skipped.
8. **Verify.** From a client, `hx nodes` shows the host as ok, `hx @<node>` lists what you expect, and each thing the user asked for works. If `hx help` lists a fleet health command, run it.
9. **Report.** Say what changed on each machine, what comes back after a reboot and what does not, and how to undo it.

## Use

1. **Find it:** `hx nodes`, then `hx @<node>`, then `hx <plugin> <action> --help`.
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
- If that is not enough, read the docs listed in [llms.txt](https://hamadtheironside.github.io/hx/llms.txt). Where they differ, this build's help wins.
