---
title: CLI reference
description: Commands and options of the hx client.
---

:::note[Pre-1.0]
Commands and output may still change between releases. [Install hx](https://hamadtheironside.github.io/hx/install/) first.
:::

## Plugin commands

Plugin commands come from the hosts, not from the client.

| Command | Does |
| --- | --- |
| `hx @<node>` | Lists what a node serves. |
| `hx [@<node>] <plugin>` | Lists one plugin's actions. |
| `hx @<node> <plugin> <action>` | Calls a command on that node. |
| `hx <plugin> <action>` | Calls it on the one node that serves it. If several do, pick one. |
| `hx @all <plugin> <action>` | Calls it on every node that serves it, in parallel. |
| `hx <plugin> <action> --help` | Describes it without calling it. |

Wherever `@all` works, use `@a,b` for two named hosts or `@tag:server` for hosts with that Tailscale tag. For example, `hx @a,b version` reports both host versions.

Command flags come from the host, such as `--all` for `disk usage`. A command that changes state asks first on a terminal, and needs `--yes` without one. Streaming commands print one event per line until the host closes the stream or you press Ctrl-C. A secret value is read from a hidden prompt or stdin, never a flag, and secret commands never run on `@all`.

The official commands are listed in the [plugin reference](/hx/docs/plugin-reference/).

## Built-in commands

| Command | Does |
| --- | --- |
| `hx help [command]` | Help, or one command's usage. |
| `hx [@<node>\|@all] version` | The client's version, or the version of a node's host. `hx --version` and `hx -V` are the same command. |
| `hx [@<node>] auth` | Who you are on the tailnet. |
| `hx [@<node>\|@all] nodes` | Tailnet nodes with host status, version and plugins. |
| `hx [@<node>\|@all] plugin list` | Plugins in this client, or installed and enabled on nodes, with versions. Without `@node`, STATE is what a host on this device serves once it runs, not whether one is running. |
| `hx init [--name <n>] [--dry-run]` | Installs Tailscale, names this device and signs in. |
| `hx init --plugins <a,b\|read-only\|none> [--yes]` | Also writes this device's host config (Linux or macOS). |
| `hx init --environment [--dotfiles <repo>]` | Also clones your chezmoi dotfiles, installs the tools they declare and applies them. See [Environment setup](/hx/docs/environment/). |
| `hx me apply\|diff\|update\|status [--profile <p>] [--dotfiles <repo>]` | Applies, previews, updates or inspects your dotfiles on this device. `apply --dry-run` changes nothing. |
| `hx plugin show <name> [--json]` | One plugin from this build: risk, state here, how to enable it, its settings, and every command with its flags. Needs no host. |
| `hx plugin enable\|disable <name> [--config <file>] [--yes]` | Edits this device's host config. Restarts nothing. |
| `hx ssh <node> [-- <command...>]` | Interactive Tailscale SSH session, or one command. |
| `hx @<node>\|@all run -- <command...>` | Runs a command over Tailscale SSH, or through the node's hx host ([`exec`](/hx/docs/plugin-reference/#exec)) where Tailscale SSH is unavailable. |
| `hx cp <src> <dst>` | Copies a file or directory. Remote paths are `@node:/path`. Like `hx sync`, it refuses a destination inside a Nextcloud data directory unless you pass `--allow-nextcloud-data`. |
| `hx sync <src> <dst>` | Syncs a directory. Takes `--exclude <pattern>`, `--dry-run`, `--delete --yes [--force] [--no-trash]` and `--watch`. See [Syncing safely](#syncing-safely). |
| `hx completion bash\|zsh\|fish` | Prints a shell completion script. |
| `hx host [--config <file>] [--check-config]` | Serves this machine. Linux and macOS. See [Host setup](/hx/docs/host-setup/). |
| `hx host install\|uninstall\|status` | Manages a systemd service that starts at boot on Linux or a launchd agent that starts at login on macOS. |
| `hx update [--dry-run] [--rollback] [--status] [--auto]` | [Signed updates](/hx/docs/updates/) from this project's GitHub Releases. |
| `hx [@all] health [--json]` | Checks this device and suggests fixes for setup problems. Combines results from every node serving `health`: exit 0 ok, 1 warn, 2 fail. A node that answered before and now doesn't is `unknown`. |
| `hx [@<node>\|@all] specs [--section <name>]` | The hardware of this machine, or of the nodes you name |
| `hx [@<node>\|@all] specs --diff [--section <name>]` | What hardware changed since your previous `--diff`, from a snapshot kept on this device (no serials, MACs or sensor readings). |
| `hx mcp [--allow-run]` | Serves tools to agents over MCP stdio. |

## Short forms

Shorter spellings of common plugin commands. They expand to the full command, so the host still validates every flag and a change still asks first.

| Short form | Expands to |
| --- | --- |
| `hx [@<node>] logs <unit> [-f] [-n 200] [--since 1h]` | `logs read` or `logs follow --unit <unit>` |
| `hx [@<node>] svc status\|start\|stop\|restart <unit>`, `svc list [pattern]` | `svc <action> --unit <unit>` |
| `hx [@<node>\|@all] disk [--all]` | `disk usage` |
| `hx [@<node>] audit [--since 24h]` | `audit list` |

Without `@node`, this device answers when it serves the command, else the one node that does.

## Output and options

Output is readable text by default.

| Option | Does |
| --- | --- |
| `--json` | Prints JSON: compact when piped, indented on a terminal. |
| `--full` | Shows all nested detail. |
| `--yes` | Confirms a command that changes state. |
| `--max-bytes <n>` | Bounds the output of `run`. |

A command whose answer is a picture (a plugin's `responseImage`) never prints it as text. Piped or redirected, standard output gets the raw bytes; `--out <path>` writes a new file, never overwriting one, and prints its path, size and type. On a terminal, or with `--json`, it needs `--out`. It runs on one node at a time and takes at most 8 MiB. The MCP server returns the picture as image content.

Failures print `hx: <reason>` to standard error and exit with a nonzero status.

## Syncing safely

`hx sync ./profile @node:profile --exclude site.json --exclude '*.xcodeproj' --delete --yes`

- `--exclude <pattern>` (repeatable, rsync filter syntax; a leading `/` anchors at the source root) keeps matching names out of the copy and protects them on the destination from `--delete`. It needs rsync on both ends; the tar fallback refuses it rather than copy what you meant to leave out.
- The destination root keeps two things that are never copied or deleted. `.hx-sync-manifest.json` is written after each successful pass: the source (`node:/path`), the time, the excludes, and each managed file's size and modification time (no hashes). `.hx-sync-trash/<UTC time>/` receives what a `--delete` pass removes, under the same relative paths, plus the previous copy of each file an rsync pass overwrites. Trash older than 14 days is purged on every pass. `--no-trash` deletes outright.
- Before a `--delete` pass, `sync` refuses (exit 1) when the source is empty, when it has less than half the files or bytes the destination's manifest records (trees under 10 files skip this ratio), or when the destination changed since its manifest was written. The message lists both sides' counts and the changed paths. Check both sides, then add `--force` to delete anyway. With `--dry-run` the same checks print a warning and the preview still runs.

## SSH logins

`ssh`, `run`, `cp` and `sync` log in as `logins.<node>`, else `login`, from the client config, else as you. Over Tailscale SSH they never use root unless you ask. A node reached through its hx host's [`exec`](/hx/docs/plugin-reference/#exec) runs the command as that host's own account instead, which is root when the host service runs as root; `run` names that account on stderr when it differs from your login. The config is `~/.config/hx/config.json`, or the file in `HX_CONFIG`:

```json
{"login": "me", "logins": {"nas": "admin"}}
```

Set `HX_PORT` if your hosts use a port other than 7710. See [Configuration](/hx/docs/configuration/#client-config) for every key.

## MCP

`hx mcp` offers `nodes`, `disk` and one tool for each plugin command your hosts advertise, except streaming ones. A command that changes state needs `confirm: true`. The `run` tool, a remote shell, exists only with `--allow-run`.

Filters:

| Flag | Does |
| --- | --- |
| `--read-only` | Serves only read-only tools and refuses a write called by name. |
| `--plugin a,b` | Serves only these plugins' tools, plus `nodes`. |
| `--exclude-plugin a` | Never serves these plugins' tools. |
| `--allow-secrets-writes` | Adds `secrets` `set` and `rm`. |

`--read-only` can't be combined with `--allow-run` or `--allow-secrets-writes`. Ready client entries are in the [examples gallery](https://github.com/HamadTheIronside/hx/tree/main/packages/cli/examples/mcp).
