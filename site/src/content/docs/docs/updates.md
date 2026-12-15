---
title: Updates
description: How hx updates itself from signed releases, automatically if you opt in.
---

## How it works

| Command | Does |
| --- | --- |
| `hx update` | Verify and install the newest signed release. |
| `hx update --dry-run` | Verify everything, install nothing. |
| `hx update --channel <name>` | Use another channel for this run. |
| `hx update --rollback` | Return to the build the last update replaced. |
| `hx update --status` | Policy, channel and the last result. |
| `hx update --auto` | One automatic run, for cron or a timer. |

`hx update` installs the newest signed release; there is no unsigned fallback. Before swapping anything, hx checks the keyring chain, the release manifest signature, the build attestation and the artifact's digest. It runs the staged build before the swap and the installed build after it, and restores the previous one if that fails. It refuses an older or expired release.

## Automatic updates

Off unless you turn them on in the [client config](/hx/docs/configuration/#client-config):

```json
{
  "update": {
    "auto": true,
    "channel": "stable",
    "checkInterval": "24h",
    "window": {"start": "02:00", "end": "05:00", "days": ["sat", "sun"], "timeZone": "UTC"}
  }
}
```

`checkInterval` runs from `1h` to `30d`. Without a `window`, any time will do. When a check is due, an ordinary command starts one detached update run and doesn't wait for it. `HX_NO_UPDATE_CHECK=1` stops that. Source checkouts, NixOS-managed binaries and development builds never update themselves.

On Linux, `sudo hx host install --auto-update` installs the hourly systemd
timer `hx-host-update.timer`. It runs as root and reads `/etc/hx/config.json`.
On macOS, `hx host install --auto-update` loads the hourly `hx-host-update`
agent for your login. It uses your client config and requires a writable
install directory. Both schedules opt in without requiring `update.auto`.
They respect the channel, interval and window. Check with `hx host status`
and remove the schedule with `hx host uninstall`.

## Signing keys

Two Ed25519 keys hold three roles: the `root` key signs the keyring and rotations, and the `release` key signs both the channel manifests and the build provenance. Because one key holds both release roles, it is kept offline and never given to CI. The build embeds the first keyring, and each later one must be signed by the root of the one before.

## Where the channel lives

On this repository's GitHub Releases. Each version's release carries its binaries and a signed `attestation.json`; a `channel` release carries the signed `stable.json`, and a `keyring` release will carry later keyrings after a rotation. The release workflow uploads the signed files only after the client's own verification accepts them.

Rotation, recovery and the exact layout are in [`docs/update-channel.md`](https://github.com/HamadTheIronside/hx/blob/main/docs/update-channel.md).
