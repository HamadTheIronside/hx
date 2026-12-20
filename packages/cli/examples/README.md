# hx examples

Ready-to-copy host configs, local plugins and MCP client entries for the public
`hx` build. Every file here is checked by [`test/examples.test.ts`](../test/examples.test.ts):
each host config passes `hx host --check-config`, each local plugin loads, and each MCP
entry parses with `hx mcp`'s own flag parser.

Copy a host config to `~/.config/hx/host.json` (`/etc/hx/host.json` as root),
or pass it with `--config`, then check it before serving:

```sh
hx host --config ./host.json --check-config
hx host --config ./host.json
```

`hx plugin enable <name>` and `hx plugin disable <name>` edit the same file for
you. Nothing restarts by itself: restart `hx host` (or `hx-host.service`) after
a change.

## Host configs

| Example | Plugins | For |
| --- | --- | --- |
| [`read-only.json`](hosts/read-only.json) | disk, specs, gpu, health, logs | What a host serves with no config: the read-only preset. `logs` serves nothing until units are allowed. |
| [`workstation.json`](hosts/workstation.json) | disk, specs, gpu, health, power | A desktop you may suspend remotely; health thresholds tuned, one expected failed unit ignored. |
| [`media-server.json`](hosts/media-server.json) | disk, health, logs, svc | Read three services' journals (with an extra redaction pattern) and restart two of them. |
| [`wake-relay.json`](hosts/wake-relay.json) | health, wake | An always-on box that wakes one named machine on its LAN. |
| [`protected-server.json`](hosts/protected-server.json) | disk, health, power | `power` enabled only so callers get a clear refusal: `protected` refuses every action. |
| [`notebook.json`](hosts/notebook.json) | health, gap | Keep a local list of what hx is missing. |
| [`inbox-nextcloud.json`](hosts/inbox-nextcloud.json) | health, inbox | One place for texts and files, kept in a Nextcloud folder. Give hx its own account and put its app password in the file `passwordFile` names. |
| [`custom-plugins.json`](hosts/custom-plugins.json) | disk + three plugins of your own | Your own procedures next to official plugins. |

### Read-only machine

```sh
hx @lab health check
hx @lab disk usage
hx @all specs collect --section cpu
```

### Services and logs with allowlists

[`media-server.json`](hosts/media-server.json) turns on the two plugins that
are closed by default:

- **`logs`** reads only the units listed in `settings.logs.units`. A bare name
  means `<name>.service`. Every message is redacted before it leaves the host;
  `redact` adds your own regular expressions, and `--grep` matches the redacted
  text.
- **`svc`** lists and inspects any unit but starts, stops or restarts only the
  units in `settings.svc.units`. With no settings every change answers 403 and
  names the setting to add.

```sh
hx @media logs read --unit jellyfin --since 1h --lines 50
hx @media logs follow --unit nginx            # streams up to five minutes; Ctrl-C stops
hx @media svc status --unit jellyfin
hx @media svc restart --unit jellyfin --yes   # sent once, never retried
```

It also admits `tag:monitor` nodes with a `read` ceiling (`allowedLogins`), so a
monitoring node can read health and logs but never restart anything. Every host
config here names `"schemaVersion": 3`. A file without it is read as schema 1, and
schema 1 and 2 files still load.

The host user must be able to read the system journal (root or the
`systemd-journal` group) and, for `svc` changes, run as root or have a polkit
rule.

### Wake and power

```sh
hx @relay wake targets
hx @relay wake send --target desk --yes
hx @desk power plan --action suspend          # checks and a one-time token
hx @desk power apply --token <token> --yes    # the token carries the action
```

## Your own plugins

Write a plugin with [`@hx-exec/sdk`](../../sdk/README.md) and list it in
`modules` (the config key for your own plugin files; paths are relative to the config file). Each file exports a named
`procedures` array from `defineModule`.

| Plugin | Kind | Commands |
| --- | --- | --- |
| [`uptime.ts`](plugins/uptime.ts) | read | `hx @lab uptime show` |
| [`motd.ts`](plugins/motd.ts) | write | `hx @lab motd show`, `hx @lab motd set --text "..." --yes` |
| [`files.ts`](plugins/files.ts) | file transfer | `hx @lab files put --file ./a.pdf --name a.pdf --yes`, `hx @lab files get --name a.pdf --out ./copy.pdf` |

A write procedure sets `hx.readOnly: false`. The client then asks for
confirmation (or `--yes`), sends the request exactly once, and reports a lost
response as an uncertain outcome instead of retrying. Handlers validate their
own input and answer client mistakes with a 4xx JSON `{ "error": "..." }`.

### Files

```sh
hx @lab files put --file ./report.pdf --name report.pdf --yes
hx @lab files get --name report.pdf --out ./copy.pdf
```

`upload` and `download` on a procedure make the request or response body the file
itself. The client streams it, gives up only when nothing moves for four minutes,
and keeps a download only when its size and SHA-256 match. It never overwrites a
local file. A plugin that should resume an interrupted upload also names a status
action: see [the SDK](../../sdk/README.md#files).

## Dotfiles

[`dotfiles/`](dotfiles) is a minimal chezmoi source for `hx init --environment` and
`hx me`: [`.chezmoidata.toml`](dotfiles/.chezmoidata.toml) declares the tools hx installs
with dnf, apt or Homebrew, and [`profile.tmpl`](dotfiles/dot_config/hx-example/profile.tmpl)
writes `~/.config/hx-example/profile` with the profile and OS. Try it from a local
copy, no GitHub account needed:

```sh
cp -R examples/dotfiles ~/hx-example-dotfiles
git -C ~/hx-example-dotfiles init -q
git -C ~/hx-example-dotfiles add -A
git -C ~/hx-example-dotfiles -c user.name=hx -c user.email=hx@example.invalid commit -qm "example dotfiles"
hx init --environment --dotfiles ~/hx-example-dotfiles
hx me status
```

## MCP clients

Put one of these in `.mcp.json` (Claude Code) or the `mcpServers` section of
your client's config:

| Example | Serves |
| --- | --- |
| [`read-only.mcp.json`](mcp/read-only.mcp.json) | Every read-only tool on every host; writes are refused even when called by name. |
| [`ops.mcp.json`](mcp/ops.mcp.json) | Two servers: a read-only one limited to disk, health and logs, and one for `svc` and `logs` only, including restarts (each needs `confirm: true`). |

`hx mcp --allow-run` adds a shell tool over Tailscale SSH; it cannot be combined
with `--read-only`.
