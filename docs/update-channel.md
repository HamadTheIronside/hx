# hx update channel

The public hx build updates itself from a **signed channel**: `hx update` installs the newest release only after verifying the keyring chain, the release manifest signature, the build attestation and the artifact digest. It checks the staged build before the swap, checks the installed build after the swap, and restores the previous build automatically when either check fails. Automatic updates are opt-in.

Code: [`packages/cli/src/update-channel/`](../packages/cli/src/update-channel), signing tool [`packages/cli/scripts/release-sign.ts`](../packages/cli/scripts/release-sign.ts), tests [`packages/cli/test/update-channel.test.ts`](../packages/cli/test/update-channel.test.ts).

## Using it

```sh
hx update                 # verify and install the newest signed release
hx update --dry-run       # verify everything, download nothing large, install nothing
hx update --channel beta  # another channel for this run
hx update --download <dir> --platform linux-arm64   # verify, write hx-linux-arm64 into <dir>, install nothing
hx update --rollback      # swap back to the build the last update replaced
hx update --status        # policy, channel URL, accepted release, last automatic result
hx update --auto          # one automatic run: obeys update.auto and the window (for cron/launchd)
```

Opt in to automatic updates in the client config (`~/.config/hx/config.json`,
or `HX_CONFIG`):

```json
{
  "update": {
    "auto": true,
    "channel": "stable",
    "checkInterval": "24h",
    "window": { "start": "02:00", "end": "05:00", "days": ["sat", "sun"], "timeZone": "UTC" }
  }
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `auto` | `false` | Automatic updates are off unless this is `true`. |
| `channel` | `stable` | Channel name (`[a-z][a-z0-9-]*`). |
| `checkInterval` | `24h` | Minimum time between automatic checks, from `1h` to `30d` (`m`, `h`, `d`). |
| `window` | always | Local `start`/`end` (`HH:MM`; `end < start` spans midnight). `days` are matched against the day when the check runs. `timeZone` is an IANA zone and defaults to UTC. |

An invalid block is an error. A typo never silently turns updates on or off.
With `auto` on, an ordinary command starts one detached `hx __auto-update` when
the interval has elapsed and the clock is inside the window. The command itself
never waits for that run. `HX_NO_UPDATE_CHECK=1` disables this trigger. Long-running hosts and
machines that rarely run hx can call `hx update --auto` from cron, a systemd
timer or launchd instead; it applies the same checks.

On Linux, `sudo hx host install --auto-update` installs the hourly systemd
timer `hx-host-update.timer`. It runs as root and reads `/etc/hx/config.json`.
On macOS, `hx host install --auto-update` loads the hourly `hx-host-update`
agent for your login. It uses your client config and requires a writable
install directory. Both schedules opt in without requiring `update.auto`.
They respect the channel, interval and window. Check with `hx host status`
and remove the schedule with `hx host uninstall`.

Automatic runs never update:

- an install managed by another updater (`HX_LAUNCHER`);
- a NixOS-managed binary (`/nix/store/...`);
- hx running from source under Bun, or a `dev` build;
- a release that already failed on this device, or that you rolled back, until
  the channel offers a newer sequence.

The install directory must be writable by the user running the update. Automatic runs do
not use `sudo`. Use a user-owned install, such as `~/.local/bin/hx`, for unattended
updates.

## Channel layout

The channel is static files under one HTTPS base URL. A release build
(`scripts/public-build.ts --release`) embeds the GitHub Releases download base of
the trust root's `repository`, which is also the repository every attestation
must name, so the channel and the trust root cannot drift apart. Nothing else
spells the URL out: `bun scripts/public-build.ts --print channel-url` shows it,
and an installed build shows it in `hx update --status`. `HX_UPDATE_URL` at
build time or at run time overrides it (empty at build time: none). Source and
bundle builds embed none and cannot update themselves. Plain HTTP is accepted
only on loopback.

| Path under the base | Content |
| --- | --- |
| `keyring/<n>.json` | Keyring version *n* ≥ 2, as a signed envelope (version 1 is embedded) |
| `channel/<channel>.json` | Signed release manifest for that channel |
| `<prefix>/hx-<os>-<arch>` | Release executables (`linux-x64`, `linux-arm64`, `darwin-arm64`) |
| `<prefix>/attestation.json` | Signed in-toto provenance statement for this release |

### On GitHub Releases

The base is `<repository>/releases/download`. GitHub
serves `<base>/<tag>/<asset>`, so each first path segment is a release tag and
the rest is an asset name. No client change and no other host is needed:

| Channel path | Release (tag) | Asset |
| --- | --- | --- |
| `v<version>/hx-linux-x64` and the other builds | `v<version>`, published by the tag | `hx-linux-x64`, … |
| `v<version>/attestation.json` | `v<version>` | `attestation.json` |
| `channel/stable.json` | `channel`, a prerelease that is never "latest" | `stable.json` |
| `keyring/2.json` (after the first rotation) | `keyring`, a prerelease that is never "latest" | `2.json` |

`release-sign.ts release` names the prefix `v<version>`, the release's tag. A
missing asset answers 404, which the client reads as "nothing there": no
`keyring` release means keyring v1 is current. Keep every keyring asset
published forever, because clients walk the chain from version 1. Replacing
`stable.json` deletes the old asset before uploading the new one, so a client
that checks in that second sees "no stable release" and tries again later.

## Design decisions

- **Envelopes.** Every signed document is a [DSSE](https://github.com/secure-systems-lab/dsse)
  envelope with Ed25519 signatures over the DSSE pre-authentication encoding.
  Payload types are `application/vnd.hx.keyring+json`,
  `application/vnd.hx.release+json` and `application/vnd.in-toto+json`. A
  signature counts only if its key holds the required role, and each key counts
  once.
- **Two keys, three roles.** The `root` key signs keyrings. The `release` key
  holds both the `release` role (channel manifests) and the `attestation` role
  (build provenance), so a stolen release key alone can ship arbitrary
  bytes. The client still checks each role and its threshold separately. A
  keyring rotation can give a role to another key, or require more signatures,
  without a client change.
- **Embedded trust root, rotation chain.** The build embeds keyring v1
  ([`trust-root.json`](../packages/cli/src/update-channel/trust-root.json)).
  Keyring *n+1* must meet the root-signature threshold of keyring *n*, which
  authorizes the change. It must also meet its own root threshold, which proves
  that the new root keys exist. It must keep the same repository. Any invalid
  link stops the update; the client never skips one.
- **Attestation.** The provenance statement names the source repository, full
  commit, version and builder. It also lists each artifact's SHA-256. The
  client requires the repository to match the keyring's repository, the version
  to match the manifest, and its own artifact's digest to appear in the
  statement. This attestation is self-issued by the release key, not by a
  third-party builder such as Sigstore. It binds the bytes to a commit, but it
  does not prove that the build is reproducible.
- **Rollback and freeze protection.** Manifests carry a channel `sequence` that
  increases with each release. The device remembers the highest sequence it
  accepted and refuses lower sequences. It also refuses two versions signed
  under one sequence. Manifests expire, with a default of 90 days, so a
  replayed old channel stops working. The device also remembers the highest
  keyring version it verified and refuses a channel that hides a later
  rotation. This state is in `~/.cache/hx/update-channel.json`. An attacker who
  can write that file can already replace the executable.
- **Transaction.** The download goes into an exclusively created file beside the
  executable. It must not exceed the manifest's `size` and must match its
  SHA-256 digest. The staged file must then pass
  `hx version --json`, which must report the manifest version. The current
  executable is copied to `.hx.previous`, and the staged file is renamed over
  it atomically. The installed executable must pass the same check. If it
  fails, the client copies `.hx.previous` back, re-checks it, and records the
  release as failed.
- **Fail closed.** A build whose embedded keyring has no keys (every build
  before the signing ceremony) refuses to update. There is no unsigned
  fallback.
- **Keys stay off GitHub.** The release workflow builds and attests the
  binaries with GitHub's own provenance, but it never holds a signing key. The
  maintainer signs offline, and the workflow publishes the signed files only
  after the client's verification accepts them.

## Key management

### Keys

| Key | Roles | Where it lives | Used for |
| --- | --- | --- | --- |
| Root | `root` | Encrypted (SOPS) in the maintainer's private repository | Keyring rotations only |
| Release | `release`, `attestation` | Encrypted (SOPS) in the maintainer's private repository | Every release, including re-signing before expiry |

Thresholds are 1 for each role. There is no second root key: if the root key
is lost, no rotation is possible, and if it is stolen, the thief can rotate the
keyring first. In both cases the fix is a new ceremony, a build with the new
`trust-root.json`, and a manual install on every device.

Never put a private key in Git unencrypted, in a command-line argument, an
environment variable, logs or chat. The signing tool reads keys only from a
file or stdin (`-`), and only one key per run may come from stdin.

### Ceremony

The two keys were generated with `release-sign.ts keygen`, encrypted, and their
public entries written to
[`trust-root.json`](../packages/cli/src/update-channel/trust-root.json) with
`repository` set to this repository. Every build from then on trusts them.

### Publishing a release to the channel

[`bun run release:publish vX.Y.Z`](releasing.md) does all of this. The steps below are what it does, for recovery
and renewal.

Nothing below is typed by hand. The release tag is the only source of a
version. `release-sign.ts release` derives `--version` from the latest GitHub
release of the trust root's repository, `--repository` from the trust root, and
`--sequence` and `--keyring` from the live channel, checked with the client's
own code: one past the published sequence (the same one when re-signing the
version it already offers, 1 on an empty channel) and the newest keyring the
chain proves. `release-sign.ts next` prints those values without signing.

1. The tag `v<version>` is pushed. The release workflow tests, builds with the channel URL
   compiled in (it fails if the binary does not report it), attests and
   publishes the GitHub release.
2. Sign offline, from `packages/cli`, over the exact bytes CI published:
   ```sh
   next=$(bun scripts/release-sign.ts next)   # {"version","tag","sequence","keyring","base","repository",...}
   tag=$(jq -r .tag <<<"$next") repo=$(jq -r '.repository | sub("^https://github.com/"; "")' <<<"$next")
   d=$(mktemp -d)
   gh release download "$tag" -R "$repo" -p 'hx-linux-*' -p 'hx-darwin-*' -D "$d/assets"
   for f in "$d"/assets/hx-*; do gh attestation verify "$f" -R "$repo"; done
   commit=$(gh api "repos/$repo/commits/$tag" --jq .sha)
   run=$(gh run list -R "$repo" --workflow release.yml --event push --json databaseId,headBranch,conclusion \
     --jq "map(select(.headBranch == \"$tag\" and .conclusion == \"success\"))[0].databaseId")
   sops decrypt --input-type binary --output-type binary "$HX_RELEASE_KEY_SOPS" | bun scripts/release-sign.ts release --dir "$d/assets" --out "$d/channel" \
     --commit "$commit" --builder "https://github.com/$repo/actions/runs/$run" --release-key -
   for t in linux/x64 linux/arm64 darwin/arm64; do
     bun scripts/release-sign.ts verify --dir "$d/channel" --platform "${t%/*}" --arch "${t#*/}"
   done
   ```
3. Publish through the same workflow. It checks out the tag, downloads the
   release's binaries, refuses files that the embedded trust root does not
   accept, an attestation for another commit, files outside `<tag>/`, or a
   sequence that does not move past the published one (re-signing the same
   sequence and version is allowed). Then it uploads `attestation.json` to the
   tag's release and `stable.json` to the `channel` release, manifest last:
   ```sh
   gh workflow run release.yml -R "$repo" -f tag="$tag" -f channel=stable \
     -f attestation="$(base64 -w0 "$d/channel/$tag/attestation.json")" \
     -f manifest="$(base64 -w0 "$d/channel/channel/stable.json")"
   ```
4. Check from an installed build: `hx update --dry-run`. `release` printed the
   version, sequence and keyring it signed with.

A manifest expires after 90 days unless you set `--expires`. Before then,
run steps 2 and 3 again: `release` re-signs the published version with its own
sequence.

### Rotation

A rotation signs keyring *n+1* with the root key
(`release-sign.ts keyring --in next.json --key <root pem|-> --out keyring/<n+1>.json`)
and uploads it as asset `<n+1>.json` on the `keyring` release (create it as a
prerelease with `--latest=false` the first time). Leave the embedded
`trust-root.json` as it is: clients walk the chain from version 1. Publish the
keyring before the first manifest signed by a new key, and pass its version as
`--keyring`. After a release-key compromise, also publish a release with a
higher sequence, so clients move past anything the attacker signed. A root
replacement is signed by the old and the new root (two `--key` arguments).

### Rotation drill

Run the drill after every change to the update-channel code:

```sh
bun scripts/release-sign.ts drill   # from packages/cli
```

The drill uses throwaway keys and the client's verification code. It rotates
the release key and then the root key. It proves that retired keys, the release
key in the root role, a keyring without its new root's signature and an edited
keyring are all refused. The same checks run through
`test/update-channel.test.ts`.

## Tests

`packages/cli/test/update-channel.test.ts` covers the update channel:

- a successful update, with the verification order checked and the previous
  build kept;
- a dry run;
- refusal of tampered updates, with nothing replaced and nothing left behind:
  - artifact bytes swapped;
  - an artifact grown beyond its declared size;
  - a manifest edited after signing;
  - an unknown signer;
  - a signer with the wrong role;
  - an unknown attestation signer;
  - a foreign repository in the attestation;
  - an attestation swapped out;
  - an expired manifest;
- refusal of a rollback, of equivocation within one sequence and of a hidden
  rotation;
- fail-closed behavior when the trust root is empty;
- refusal of plain HTTP;
- a staged self-check failure;
- failed update auto-restore: the installed build fails its health check,
  the previous build is restored, and automatic runs skip the release until a
  newer one appears;
- `--rollback`;
- the two-key layout: one release key signs manifest and attestation, tampering
  is still refused, and the signing tool reads that key once from stdin;
- rotation through the client and the rotation drill;
- the automatic-update switch, window and interval;
- the passive trigger;
- externally managed, NixOS and source installs refusing automatic updates;
- config validation;
- time zones and midnight windows.
