# hx update channel (0.2.0)

> **Status: not in service.** 0.2.0 is not released, the signing keys have not been created, the embedded keyring is empty and no channel is published. Every build of `main` refuses `hx update`. v0.1.0 has no `hx update` command; re-run the installer to move to a newer release.

The public hx build is designed to update itself from a **signed channel**: `hx update` installs the newest release only after verifying the keyring chain, the release manifest signature, the build attestation and the artifact digest. It checks the staged build before the swap, checks the installed build after the swap, and restores the previous build automatically when either check fails. Automatic updates are opt-in.

Code: [`packages/cli/src/update-channel/`](../packages/cli/src/update-channel), signing tool [`packages/cli/scripts/release-sign.ts`](../packages/cli/scripts/release-sign.ts), tests [`packages/cli/test/update-channel.test.ts`](../packages/cli/test/update-channel.test.ts).

## Using it

```sh
hx update                 # verify and install the newest signed release
hx update --dry-run       # verify everything, download nothing large, install nothing
hx update --channel beta  # another channel for this run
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

The channel is static files served from one HTTPS base URL. The build embeds
that URL through `HX_UPDATE_URL` in `scripts/public-build.ts`, and the
`HX_UPDATE_URL` environment variable overrides it. Plain HTTP is accepted only
on loopback.

| Path | Content |
| --- | --- |
| `keyring/<n>.json` | Keyring version *n* ≥ 2, as a signed envelope (version 1 is embedded) |
| `channel/<channel>.json` | Signed release manifest for that channel |
| `<prefix>/hx-<os>-<arch>` | Release executables (`linux-x64`, `linux-arm64`, `darwin-arm64`) |
| `<prefix>/attestation.json` | Signed in-toto provenance statement for this release |

Keep every keyring version published forever, because clients walk the chain
from version 1.

## Design decisions

- **Envelopes.** Every signed document is a [DSSE](https://github.com/secure-systems-lab/dsse)
  envelope with Ed25519 signatures over the DSSE pre-authentication encoding.
  Payload types are `application/vnd.hx.keyring+json`,
  `application/vnd.hx.release+json` and `application/vnd.in-toto+json`. A
  signature counts only if its key holds the required role, and each key counts
  once.
- **Three roles.** `root` keys sign keyrings. `release` keys sign channel
  manifests. `attestation` keys sign build provenance. An artifact installs only
  if the release key and the attestation key agree on its digest, so a stolen
  release key alone cannot ship arbitrary bytes when the roles use different keys.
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
  statement. This attestation is self-issued by the attestation key, not by a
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
- **Fail closed.** A build whose embedded keyring has no keys, like the build
  in this repository before the signing ceremony, refuses to update. There is no
  unsigned fallback.

## Key management

### Keys

| Key | Role | Where it lives | Used for |
| --- | --- | --- | --- |
| Primary root | `root` | Encrypted file on the maintainer's workstation; decrypted only for a rotation | Routine keyring rotations |
| Offline root | `root` | Never on a networked machine: an encrypted USB key or paper backup (`age`/`sops` export) in a separate physical location | Recovery when the primary root is lost or compromised |
| Release | `release` | Encrypted; decrypted into the signing pipe for each release | Channel manifests (including re-signing before expiry) |
| Attestation | `attestation` | Release CI secret, or a second encrypted file if CI is not used | Build provenance |

Thresholds start at 1 for each role. With one primary and one offline root,
either root can rotate the keyring alone. That lets the offline key recover
when the primary is lost. It also means **a compromised primary root can rotate
the keyring**. Keep the primary root out of CI and out of any always-on host. To
remove this single-key risk, add a third root key and raise
`thresholds.root` to 2 in a keyring rotation. The client already enforces
thresholds above 1.

Never put a private key in Git, a command-line argument, an environment
variable, logs or chat. The signing tool reads keys only from a file or stdin
(`-`), and only one key per run may come from stdin.

### Ceremony before the first signed release (pending)

The repository currently ships an **empty** trust root. This ceremony has **not**
happened. Until it does, every build refuses `hx update`.

1. On a trusted workstation, generate each key into a new file. The command
   prints only the public key entry:
   ```sh
   cd packages/cli
   bun scripts/release-sign.ts keygen --out /dev/shm/hx-root.pem
   bun scripts/release-sign.ts keygen --out /dev/shm/hx-root-offline.pem
   bun scripts/release-sign.ts keygen --out /dev/shm/hx-release.pem
   bun scripts/release-sign.ts keygen --out /dev/shm/hx-attestation.pem
   ```
2. Encrypt the primary root, release and attestation keys (for example with
   SOPS). Move the offline root to its offline medium. Shred every plaintext copy
   from `/dev/shm`. Record each key ID and its location privately.
3. Fill [`trust-root.json`](../packages/cli/src/update-channel/trust-root.json)
   with the four public entries and their roles, plus the public repository's
   HTTPS URL as `repository`. Commit the change. It contains public keys only.
4. Set `HX_UPDATE_URL` for the public release build to the channel's HTTPS base.
   Builds made before steps 3 and 4 cannot update themselves. Install their
   first signed build by hand.

### Signing a release

The [release workflow](../.github/workflows/release.yml) does not sign or publish
channel files yet, and sets no `HX_UPDATE_URL`. The steps are manual:

```sh
bun scripts/public-build.ts --release dist/release      # with HX_VERSION and HX_UPDATE_URL set
sops -d <release key file> | bun scripts/release-sign.ts release --dir dist/release --out dist/channel \
  --version 0.2.0 --sequence <previous + 1> --commit "$(git rev-parse HEAD)" \
  --repository <public repo URL> --builder <builder id> --keyring <current keyring version> \
  --release-key - --attestation-key <attestation key file>
bun scripts/release-sign.ts verify --dir dist/channel   # the client's own verification, offline
```

Upload `dist/channel/` to the channel base, with the release files first and
`channel/<channel>.json` last. Before a manifest expires, re-sign the same
release with the same sequence and version and a later `--expires`.

### Rotation

- **Routine release or attestation key rotation.** Write keyring *n+1* with the
  new public key. Sign it with the primary root:
  `bun scripts/release-sign.ts keyring --in keyring-next.json --key <primary root pem|-> --out dist/channel/keyring/<n+1>.json`.
  Publish it before the first manifest signed by the new key. Set
  `--keyring <n+1>` on those manifests.
- **Lost or compromised primary root.** Generate a replacement primary. Write
  keyring *n+1* without the old primary. Sign it with the offline root **and**
  the replacement primary, using two `--key` arguments. Retire the old primary
  everywhere.
- **Compromised release or attestation key.** Do a routine rotation now. Then
  publish a manifest with a higher sequence, signed by the new key, so clients
  move past anything the attacker signed.

### Rotation drill

Run the drill quarterly and after every change to the update-channel code:

```sh
bun scripts/release-sign.ts drill
```

The drill uses throwaway keys and the client's verification code. It proves
the following:

- the client follows a release-key rotation and refuses the retired key;
- the offline root replaces a lost primary root;
- the retired root cannot sign keyring *n+1*;
- a keyring without signatures from its own new roots is refused;
- a keyring edited after signing is refused.

The same checks run in CI through `test/update-channel.test.ts`.

The **live drill** for the real offline key, once a year, follows these steps:

1. Retrieve the offline root.
2. In a staging channel directory, sign keyring *n+1*. It must contain the same
   keys and be signed by the offline root and the primary root.
3. Run `release-sign.ts verify --dir <staging> --root <embedded trust root>`.
4. Do not publish it.
5. Record the date and the key ID that signed it.

A failed live drill means the offline key or its passphrase is gone. Replace it
with a normal rotation while the primary root still works.

## Tests

`apps/hx/cli/test/update-channel.test.ts` covers the update channel:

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
- **failed update auto-restore**: the installed build fails its health check,
  the previous build is restored, and automatic runs skip the release until a
  newer one appears;
- `--rollback`;
- rotation through the client and the rotation drill;
- the automatic-update switch, window and interval;
- the passive trigger;
- externally managed, NixOS and source installs refusing automatic updates;
- config validation;
- time zones and midnight windows.
