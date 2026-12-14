---
title: CLI reference
description: Commands of the public hx client, and what only the full build does.
---

:::caution[Pre-release]
Neither build can be installed from the repository yet.
:::

## Public client

```text
hx nodes | hx @node [module [action [flags]]] [--json] | hx version
```

| Command | Does |
| --- | --- |
| `hx nodes` | Lists tailnet peers with a status: `ok`, `no-host`, `offline` or `error`. |
| `hx @<node>` | Lists the node's commands: module, action, summary and flags. |
| `hx @<node> <module>` | Lists one module's commands. |
| `hx @<node> <module> <action>` | Calls a read-only `GET` command. |
| `hx @<node> <module> <action> --help` | Describes it without calling it. |
| `hx version` | Prints the client version. |
| `hx help` | Prints the usage line. |

Output is JSON whether or not you pass `--json`. Command flags come from the host, such as `--all` for `disk usage`.

On failure it prints `hx: <reason>` to standard error and exits with status 1. It refuses writes, streaming commands, commands that need confirmation, and `@all`. Set `HX_PORT` if your hosts use a port other than 7710.

## Full build

Not published. In addition to the above:

| Command | Does |
| --- | --- |
| `hx <module> <action>` | Runs on the node that hosts the module. If several do, pick one with `@<node>` or use `@all`. |
| `hx @all <module> <action>` | Runs on every node that hosts it, in parallel. |
| `hx <module> --help` | Lists a module's actions. |
| `hx host [--config <file>] [--check-config]` | Serves modules. See [Host setup](/hx/docs/host-setup/). |
| `hx mcp` | Serves the commands to agents over MCP stdio. |
| `hx completion bash\|zsh\|fish` | Prints a shell completion script. |

It prints readable text by default.

| Option | Does |
| --- | --- |
| `--json` | Prints the host's response as JSON. |
| `--full` | Shows all nested detail. |
| `--yes` | Confirms a command that changes state. |
| `--max-bytes <n>` | Bounds the output. Not for `host` or `mcp`. |

`hx plugin` commands are [planned](/hx/plugins/) and don't exist yet.
