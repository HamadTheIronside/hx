---
title: CLI reference
description: Commands and options of the hx client.
---

:::note[Pre-1.0]
Commands and output may still change between releases. [Install hx](https://hamadtheironside.github.io/hx/install/) first.
:::

## Module commands

Module commands come from the hosts, not from the client.

| Command | Does |
| --- | --- |
| `hx @<node>` | Lists what a node serves. |
| `hx [@<node>] <module>` | Lists one module's actions. |
| `hx @<node> <module> <action>` | Calls a command on that node. |
| `hx <module> <action>` | Calls it on the one node that serves it. If several do, pick one. |
| `hx @all <module> <action>` | Calls it on every node that serves it, in parallel. |
| `hx <module> <action> --help` | Describes it without calling it. |

Command flags come from the host, such as `--all` for `disk usage`. A command that changes state asks first on a terminal, and needs `--yes` without one. Streaming commands print one event per line until the host closes the stream or you press Ctrl-C.

## Built-in commands

| Command | Does |
| --- | --- |
| `hx help [command]` | Help, or one command's usage. |
| `hx [@<node>\|@all] version` | The client's version, or the version of a node's host. |
| `hx [@<node>] auth` | Who you are on the tailnet. |
| `hx [@<node>\|@all] nodes` | Tailnet nodes with host status, version and modules. |
| `hx [@<node>\|@all] plugin list` | Plugins in this client, or installed and enabled on nodes, with versions. |
| `hx init [--name <n>] [--dry-run]` | Installs Tailscale, names this device and signs in. |
| `hx ssh <node> [-- <command...>]` | Interactive Tailscale SSH session, or one command. |
| `hx @<node>\|@all run -- <command...>` | Runs a command over Tailscale SSH. |
| `hx cp <src> <dst>` | Copies a file or directory. Remote paths are `@node:/path`. |
| `hx sync <src> <dst>` | Syncs a directory. Takes `--dry-run`, `--delete --yes` and `--watch`. |
| `hx completion bash\|zsh\|fish` | Prints a shell completion script. |
| `hx host [--config <file>] [--check-config]` | Serves this machine. Linux only. See [Host setup](/hx/docs/host-setup/). |
| `hx mcp [--allow-run]` | Serves tools to agents over MCP stdio. |

`hx plugin enable` and `disable` are [planned](/hx/plugins/) and don't exist yet.

## Output and options

Output is readable text by default.

| Option | Does |
| --- | --- |
| `--json` | Prints JSON: compact when piped, indented on a terminal. |
| `--full` | Shows all nested detail. |
| `--yes` | Confirms a command that changes state. |
| `--max-bytes <n>` | Bounds the output of `run`. |

Failures print `hx: <reason>` to standard error and exit with a nonzero status.

## SSH logins

`ssh`, `run`, `cp` and `sync` log in as `logins.<node>`, else `login`, from the client config, else as you. They never use root unless you ask. The config is `~/.config/hx/config.json`, or the file in `HX_CONFIG`:

```json
{"login": "me", "logins": {"nas": "admin"}}
```

Set `HX_PORT` if your hosts use a port other than 7710.

## MCP

`hx mcp` offers `nodes`, `disk` and one tool for each module command your hosts advertise, except streaming ones. A command that changes state needs `confirm: true`. The `run` tool, a remote shell, exists only with `--allow-run`.
