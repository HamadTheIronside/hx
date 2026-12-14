---
title: Configuration
description: The host config, schema versions, allowedLogins, plugin settings and the client config.
---

:::caution[Versions]
[v0.1.0](https://github.com/HamadTheIronside/hx/releases/tag/v0.1.0), the only release, reads just `plugins` and `modules`, and only with `--config`. Everything else on this page is **0.2.0, which is not released yet**: [build from source](/hx/install/#from-source) to use it.
:::

## Where the host config lives

| Started as | File read without `--config` | |
| --- | --- | --- |
| root, or the `hx-host` service | `/etc/hx/host.json` | 0.2.0 |
| any other user | `~/.config/hx/host.json` (`XDG_CONFIG_HOME` applies) | 0.2.0 |

With `--config <file>`, that file is read. With no file at all, the host serves the read-only preset. `hx plugin enable` and `disable` edit the file for the user who runs them.

## Keys

```json
{
  "schemaVersion": 2,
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
| `schemaVersion` | The schema the file is written in. Current: `2`. |
| `plugins` | [Official plugin](/hx/docs/plugin-reference/) names. |
| `modules` | [Your own module](/hx/docs/writing-a-module/) files, absolute or relative to the config. |
| `settings` | Per-plugin settings, only for plugins listed in `plugins`. |
| `allowedLogins` | Callers admitted besides the node's owner. |

All keys are optional. An unknown key, a repeated plugin or settings for a plugin that isn't listed fail the check. Validate before serving:

```sh
hx host --config ./host.json --check-config
```

## Schema versions

- A file without `schemaVersion` is schema 1, the v0.1.0 format. It keeps loading unchanged in 0.2.0: it is upgraded in memory and never rewritten.
- New keys such as `allowedLogins` need `"schemaVersion": 2`.
- A file with a schema newer than the build understands is refused, so an access rule is never silently dropped.
- v0.1.0 refuses `schemaVersion`, `settings` and `allowedLogins`.

## allowedLogins

By default a host accepts only devices signed in as its own user. `allowedLogins` admits more callers, each with a ceiling.

| Entry | Admits |
| --- | --- |
| `"friend@example.com": "read"` | Untagged devices signed in with that login. |
| `"tag:monitor": "read"` | Devices carrying that tag. A tagged device is admitted only through its tags. |

- `read` reaches read-only commands only. A write answers `403`. It does reach every read-only command the host serves, including allowed journals and `specs collect --reveal`.
- `write` reaches everything except secrets.
- The node's owner always has `write`.
- A tagged host has no owner, so it admits only the entries listed here.
- [`secrets`](/hx/docs/plugin-reference/#secrets) ignores this list: node owner only.
- The other person's device must also be able to reach port 7710 under your tailnet policy.

## Plugin settings

| Plugin | Setting | Default |
| --- | --- | --- |
| `health` | `loadPerCpuWarn`, `memoryAvailableWarnPct`, `diskWarnPct`, `diskFailPct` | `2`, `10`, `90`, `97` |
| `health` | `ignoreUnits`: failed units to leave out | none |
| `logs` | `units`: units whose journal may be read | none, so every read is refused |
| `logs` | `redact`: extra regular expressions | built-in patterns only |
| `svc` | `units`: units that may be started, stopped or restarted | none, so every change is refused |
| `power` | `protected`: refuse every action | `false` |
| `power` | `actions`: `suspend`, `reboot`, `poweroff` | `["suspend"]` |
| `power` | `delaySeconds`: 1 to 300 | `3` |
| `wake` | `targets`: name to `{mac, broadcast?, port?}` | none |
| `wake` | `packets`: 1 to 10 | `3` |
| `secrets` | `repo`, `remote`, `branch`, `files`, `ageKeyFile` | none: all required |

`disk`, `specs`, `gpu` and `gap` need no settings.

## Client config

`~/.config/hx/config.json`, or the file in `HX_CONFIG`:

```json
{"login": "me", "logins": {"nas": "admin"}, "update": {"auto": false}}
```

`login` and `logins` set the SSH user for `ssh`, `run`, `cp` and `sync`. `update` is 0.2.0 only: see [Updates](/hx/docs/updates/). An unknown key is an error.

## Environment variables

| Variable | Does |
| --- | --- |
| `HX_PORT` | Host port, default 7710. Set it on the host and the client. |
| `HX_CONFIG` | Client config file. |
| `HX_UPDATE_URL` | Overrides the update channel base URL (0.2.0). Release builds have this repository's GitHub Releases built in (see `hx update --status`); builds from source have none. |
| `HX_NO_UPDATE_CHECK` | `1` stops background update runs (0.2.0). |
| `HX_VERSION`, `HX_INSTALL_DIR` | Read by the installer. |
