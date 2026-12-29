---
title: Configuration
description: The host config, schema versions, allowedLogins, the operator account, plugin settings and the client config.
---

## Where the host config lives

| Started as | File read without `--config` | |
| --- | --- | --- |
| root, or the `hx-host` service | `/etc/hx/host.json` |
| any other user | `~/.config/hx/host.json` (`XDG_CONFIG_HOME` applies) |

With `--config <file>`, that file is read. With no file at all, the host serves the read-only preset. `hx plugin enable` and `disable` edit the file for the user who runs them.

## Keys

```json
{
  "schemaVersion": 3,
  "plugins": ["disk", "health", "logs", "svc"],
  "modules": ["./rootfs.ts"],
  "settings": {
    "logs": { "units": ["jellyfin", "nginx"] },
    "svc": { "units": ["nginx"] }
  },
  "allowedLogins": { "friend@example.com": "read", "tag:monitor": "read" }
}
```

| Key | Meaning |
| --- | --- |
| `schemaVersion` | The schema the file is written in. Current: `3`. |
| `plugins` | [Official plugin](/hx/docs/plugin-reference/) names. |
| `modules` | [Your own plugin](/hx/docs/writing-a-plugin/) files, absolute or relative to the config. |
| `settings` | Per-plugin settings, only for plugins listed in `plugins`. |
| `allowedLogins` | Callers admitted besides the node's owner. |
| `operator` | The account [operator-only procedures](#operator) run as. |
| `listen` | An IP address to bind instead of the Tailscale address, for a host [behind a forwarded port](#listen). |

All keys are optional. An unknown key, a repeated plugin or settings for a plugin that isn't listed fail the check. Validate before serving:

```sh
hx host --config ./host.json --check-config
```

## Schema versions

- A file without `schemaVersion` is schema 1, the original format. It keeps loading unchanged: it is upgraded in memory and never rewritten.
- `allowedLogins` needs `"schemaVersion": 2` or later, and `operator` and `listen` need `3`. Schema 1 and 2 files keep loading.
- A file with a schema newer than the build understands is refused, so an access rule is never silently dropped.

## listen

The host binds this node's Tailscale address. In a container that address is not in the network namespace, so the config can name an IP address to bind instead (hx 0.3.7 or later):

```json
{ "schemaVersion": 3, "plugins": ["disk"], "listen": "0.0.0.0" }
```

Mount tailscaled's socket into the container and publish the same port number the host listens on, because the `Host` header must match it. Callers are still identified by tailscaled whois on their source address, so forwarding must keep the real tailnet source address. **Make sure only tailnet traffic can reach the forwarded port**: publish it on the node's Tailscale address or firewall it. `hx host --check-config` and the startup log show the listen address.

## allowedLogins

By default a host accepts only devices signed in as its own user. `allowedLogins` admits more callers, each with a ceiling.

| Entry | Admits |
| --- | --- |
| `"friend@example.com": "read"` | Untagged devices signed in with that login. |
| `"tag:monitor": "read"` | Devices carrying that tag. A tagged device is admitted only through its tags. |

- `read` reaches read-only commands only. A write answers `403`. It does reach every read-only command the host serves, including allowed journals and `specs collect --reveal`.
- `write` reaches everything except secrets and other owner-only commands.
- The node's owner always has `write`.
- A tagged host has no owner, so it admits only the entries listed here.
- [`secrets`](/hx/docs/plugin-reference/#secrets) ignores this list: node owner only.
- The other person's device must also be able to reach port 7710 under your tailnet policy.

### Limit an entry to some plugins

An entry may be an object that names plugins (hx 0.3.9 or later, `"schemaVersion": 3`). This admits a CI runner to `deploy` and nothing else:

```json
{ "schemaVersion": 3, "modules": ["./deploy.ts"], "allowedLogins": { "tag:deploy": { "ceiling": "write", "plugins": ["deploy"] } } }
```

- `ceiling` is `read` or `write`, and applies to the listed plugins. `plugins` needs at least one name; an unknown key is an error. A name the host doesn't serve grants nothing.
- The caller reaches only those plugins' commands, including their file transfers. Everything else answers `403`: other plugins, raw plugin routes (also a listed plugin's own), secrets and operator-only commands, and unknown paths.
- `/.well-known/hx` and the OpenAPI document list only what that caller can reach.
- A device with several tags: if any of them has a whole-host entry (`"read"` or `"write"`), only the whole-host entries apply, as if the limited ones weren't there. Otherwise the limited entries add up, each plugin at the highest ceiling of the entries that list it.
- The node's owner is never limited.

## operator

A procedure in your own plugin with `operatorOnly: true` runs its commands as a named local account, for example to read files in
that account's home. The host refuses such a plugin unless the config names the account:

```json
{ "schemaVersion": 3, "modules": ["./briefing.ts"], "operator": { "user": "alice", "home": "/home/alice" } }
```

- The account must exist, must not be root, and must have that home directory. Otherwise the host does not start.
- The host must run as root or as that account. As root it drops to the account (`setpriv`) for each command.
- The `secrets` plugin's `git` and `sops` also run as this account when the config names one.
- Only the node's owner can call an operator-only procedure, checked with a fresh whois on every call. `allowedLogins` does not apply.
- On the host machine itself the operator account keeps the owner's access, like the host's own account and root, so a host running as root still takes `hx` commands from that account's login.

## Plugin settings

<!-- generated:plugins settings -->
| Plugin | Setting | Meaning |
| --- | --- | --- |
| `disk` | `inventory` | expected SATA ports by node, to report a port whose disk is missing: node -> {"ata1": {name, state}} (Linux; default none) |
| `specs` | `inventory` | expected SATA ports by node, to report a port whose disk is missing: node -> {"ata1": {name, state}} (Linux; default none) |
| `health` | `loadPerCpuWarn` | 1-minute load average per CPU that warns (default 2) |
| `health` | `cpuTempWarnC` | CPU temperature in °C that warns (default 85) |
| `health` | `cpuTempFailC` | CPU temperature in °C that fails (default 95) |
| `health` | `memoryAvailableWarnPct` | available memory % below which it warns (default 10) |
| `health` | `diskWarnPct` | filesystem use % that warns (default 90) |
| `health` | `diskFailPct` | filesystem use % that fails (default 97) |
| `health` | `ignoreUnits` | failed units to leave out, exact names (default none) |
| `logs` | `units` | units whose journal may be read; a bare name is a .service (default none: every read is refused) |
| `logs` | `redact` | extra regular expressions redacted after the built-in credential patterns |
| `power` | `protected` | true refuses every action (default false) |
| `power` | `actions` | allowed actions: suspend, reboot, poweroff (default suspend only) |
| `power` | `delaySeconds` | seconds between apply and the action, 1 to 300 (default 3) |
| `power` | `checks` | extra idle checks: {name, command: ["/program", ...]} (idle when it exits 0) or {name, process: "<regex>"} (busy while a ps line matches); default none |
| `wake` | `targets` | machines callers may wake: name -> {mac, broadcast?, port?} (default none) |
| `wake` | `packets` | magic packets per wake, 1 to 10 (default 3) |
| `secrets` | `repo` | absolute path of the Git checkout holding the SOPS files (required) |
| `secrets` | `remote` | Git remote to push to, such as origin (required) |
| `secrets` | `branch` | branch to commit to, such as main (required) |
| `secrets` | `files` | alias -> SOPS YAML path inside the repo, 1 to 32 (required) |
| `secrets` | `ageKeyFile` | absolute path of the age identity that decrypts them (required) |
| `secrets` | `forwardTo` | instead of all the above: the tailnet node that holds the store; this host checks and audits each call, then forwards it there |
| `svc` | `units` | units start, stop and restart may change, exact names; a bare name is a .service (default none). Reads cover every unit |
| `docker` | `containers` | containers action may start, stop or restart, exact names (default none). Reads cover every container |
| `docker` | `socket` | Docker Engine socket, absolute path (default /var/run/docker.sock) |
| `docker` | `redact` | extra regular expressions redacted from log lines |
| `jobs` | `timers` | timers run may trigger, exact names; a bare name is a .timer (default none). Reads cover every timer |
| `inbox` | `store` | where items are kept: {type: "folder", path: "/absolute/folder"} (default: hx/inbox in the host's state directory) or {type: "webdav", url, username, passwordFile, allowHttp} for Nextcloud or another WebDAV server with ETags |
| `exec` | `maxSeconds` | the longest a command may run, in seconds, 1 to 86400 (default 3600) |
<!-- /generated:plugins -->

Plugins not listed take no settings. `hx plugin show <name>` prints one plugin's settings, commands and flags.

## Client config

`~/.config/hx/config.json`, or the file in `HX_CONFIG`:

```json
{"login": "me", "logins": {"nas": "admin"}, "update": {"auto": false}, "environment": {"repo": "your-name/dotfiles"}}
```

`login` and `logins` set the SSH user for `ssh`, `run`, `cp` and `sync`. `update` configures [Updates](/hx/docs/updates/). `environment.repo` is your dotfiles repository for [Environment setup](/hx/docs/environment/). An unknown key is an error.

### Your own commands

`commands` adds commands to the client. Each entry names a local TypeScript or JavaScript file, absolute or relative to the config, that exports a command of that name:

```json
{"commands": {"morning": "./morning.ts"}}
```

```ts
// ~/.config/hx/morning.ts
import { defineCommands } from "@hx-exec/sdk";

export const commands = defineCommands([{
  name: "morning",
  summary: "Say good morning",
  usage: "hx morning [name]",
  run: ({ args, out }) => out(`Good morning, ${args[0] ?? "you"}\n`),
}]);
```

```console
$ hx morning Alice
Good morning, Alice
```

- hx supplies `@hx-exec/sdk`. Bundle any other dependency into the file.
- Nothing is loaded until you call the command or run `hx help`, which lists your commands.
- A command runs with your privileges. Load only code you trust.
- Built-in commands keep their names. Your command comes before a plugin of the same name.
- `hx @<node> <name>` reaches your command only when it sets `nodes: true`. Otherwise it means the plugin on that node.

Every field is in the [SDK reference](/hx/docs/sdk-reference/#command).

### Preferred nodes

When several nodes serve a plugin, a command without `@<node>` asks you to choose. `prefer` chooses for you:

```json
{"prefer": {"docker": "nas"}}
```

If the preferred node is away, the command fails instead of running somewhere else. `@<node>` and `@all` ignore `prefer`, and the short forms that read this device (`hx disk`, `hx audit`) still do.

### One config for every account

hx also reads `commands` and `prefer` from `/etc/hx/config.json`, so every account on a machine gets them. Entries in your own file win. Nothing else in the shared file affects your commands.

## Environment variables

| Variable | Does |
| --- | --- |
| `HX_PORT` | Host port, default 7710. Set it on the host and the client. |
| `HX_CONFIG` | Client config file. |
| `HX_DOTFILES_REPO` | Dotfiles repository for `hx init --environment` and `hx me`, ahead of the client config. |
| `HX_UPDATE_URL` | Overrides the update channel base URL (`hx update --status` shows the current one). |
| `HX_NO_UPDATE_CHECK` | `1` stops background update runs. |
| `HX_VERSION`, `HX_INSTALL_DIR` | Read by the installer. |
