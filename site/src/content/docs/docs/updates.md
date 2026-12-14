---
title: Updates
description: How hx is updated today, the signed update channel in 0.2.0, where it lives and the state of its keys.
---

## Today

**Re-run the installer** to move to a newer release:

```sh
curl -fsSL https://github.com/HamadTheIronside/hx/releases/latest/download/install.sh | sh
```

Restart any running host afterwards.

:::note[Signed updates start with 0.2.0]
`hx update` is part of **0.2.0, which is not released yet**. Its signing keys exist and are built in, and release builds know the channel. The channel's first manifest is published with v0.2.0. Until then a release build answers that the channel has no stable release. A build from source has no channel built in.

There is no unsigned fallback. v0.1.0 has no `hx update` command: install 0.2.0 once with the installer, and it can update itself from then on.
:::

## How it works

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

Two Ed25519 keys hold three roles: the **root** key signs the keyring and rotations, and the **release** key signs both the channel manifests and the build provenance. Because one key holds both release roles, it is kept offline and never given to CI. The build embeds the first keyring, and each later one must be signed by the root of the one before.

| Step | State |
| --- | --- |
| Verification code and signing tool | Written and tested |
| Root and release keys | Created and stored encrypted |
| Public keys embedded in the build | Done ([`trust-root.json`](https://github.com/HamadTheIronside/hx/blob/main/packages/cli/src/update-channel/trust-root.json)) |
| Channel URL built into release builds | Done: this repository's GitHub Releases, derived from the trust root; `hx update --status` shows it |
| First signed manifest (sequence 1) | **Ready, published after the first release tag with these keys (0.2.0)** |

## Where the channel lives

On this repository's GitHub Releases. Each version's release carries its binaries and a signed `attestation.json`; a `channel` release carries the signed `stable.json`, and a `keyring` release will carry later keyrings after a rotation. The release workflow uploads the signed files only after the client's own verification accepts them.

Rotation, recovery and the exact layout are in [`docs/update-channel.md`](https://github.com/HamadTheIronside/hx/blob/main/docs/update-channel.md).
