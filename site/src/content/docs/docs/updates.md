---
title: Updates
description: How hx is updated today, the signed update channel in 0.2.0 and the state of its signing keys.
---

## Today

**Re-run the installer** to move to a newer release:

```sh
curl -fsSL https://github.com/HamadTheIronside/hx/releases/latest/download/install.sh | sh
```

Restart any running host afterwards.

:::caution[Signed updates are not in service]
`hx update` is part of **0.2.0, which is not released**, and its **signing keys have not been created**. The embedded keyring is empty and no channel is published, so every build answers:

```console
$ hx update
hx: this hx build carries no update signing keys; install a signed release by hand
```

There is no unsigned fallback. v0.1.0 has no `hx update` command.
:::

## How it is designed to work

| Command | Does |
| --- | --- |
| `hx update` | Verify and install the newest signed release. |
| `hx update --dry-run` | Verify everything, install nothing. |
| `hx update --channel <name>` | Use another channel for this run. |
| `hx update --rollback` | Return to the build the last update replaced. |
| `hx update --status` | Policy, channel and the last result. |
| `hx update --auto` | One automatic run, for cron or a timer. |

Before swapping anything, hx checks the keyring chain, the release manifest signature, the build attestation and the artifact's digest. It runs the staged build before the swap and the installed build after it, and restores the previous one if that fails. It refuses an older or expired release.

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

## Signing keys

Three roles, all Ed25519: **root** keys sign the keyring and rotations, a **release** key signs channel manifests, and an **attestation** key signs build provenance. The build embeds the first keyring, and each later one must be signed by the roots of the one before.

| Step | State |
| --- | --- |
| Verification code and signing tool | Written and tested |
| Root, offline root, release and attestation keys | **Pending** |
| Public keys embedded in the build | **Pending** |
| Channel URL built in and channel published | **Pending** |

The key ceremony, rotation, recovery and channel layout are in [`docs/update-channel.md`](https://github.com/HamadTheIronside/hx/blob/main/docs/update-channel.md).
