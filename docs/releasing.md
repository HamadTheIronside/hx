# Releasing

**The tag is the version.** No `package.json` here carries a version. The release workflow builds the binaries
with the pushed tag's version (`hx version` and every plugin report it) and stamps it into the SDK tarball; the SDK
workflow stamps it before publishing `@hx-exec/sdk`, so the SDK always ships at the hx version. The site is built
from the same tag, with the plugin pages generated from that tag's catalog. `bun packages/cli/scripts/public-build.ts --print
channel-url` shows the update channel a release build embeds (derived from the trust root's repository).

## Publish

hx is developed and released in this repository. You need `gh` signed in with contents and Actions write access to
it, `sops` with access to the release key, and the Bun version in `package.json`.

1. Merge the code and `docs/releases/vX.Y.Z.md` into `main`.
2. From a clean checkout of the head of `main`:

   ```sh
   bun install --frozen-lockfile
   export HX_RELEASE_KEY_SOPS=<path to the SOPS-encrypted release key>
   export HX_LEAK_SCAN_SITE=<path to the private site.json>   # optional
   bun run release:publish vX.Y.Z
   ```

The command creates the tag on `main` through GitHub (the only place the version is written), waits for the workflows
below, checks each binary's GitHub provenance against the workflow, tag and commit, signs the
[update channel](update-channel.md) on your machine, publishes it, verifies the downloaded release on all three
platforms, and checks npm and the live site. Keep it running until it prints `Verified`, and run one release at a time.
On Linux, a `gh` too old to verify attestations is replaced for the run by a digest-pinned build.

The [release workflow](../.github/workflows/release.yml) tests, builds `hx-linux-x64`, `hx-linux-arm64` and
`hx-darwin-arm64` with `bun build --compile`, packs the SDK, writes `checksums.txt`, attests the build provenance and
publishes the GitHub release with `install.sh`. After it succeeds, the
[SDK publish workflow](../.github/workflows/publish-sdk.yml) publishes `@hx-exec/sdk` to npm with trusted publishing
(no stored token) unless that version is already there. It needs the `npm` environment and a trusted publisher
configured on npmjs.com.

The signing key never reaches GitHub; neither workflow can sign.

## Verify

`bun run release:publish --dry-run` checks the latest release, its signed channel, npm and the site without creating
a tag, reading the key or running a workflow. From an installed build, `hx update --status` names the channel and
`hx update --dry-run` reports the version and sequence.

## Recover

- A tag that exists is never moved, and the command only releases a new one. Rerun a failed release, SDK or Pages job
  in Actions.
- The release exists but the channel was not published: sign and publish it by hand with steps 2 and 3 of
  [Publishing a release to the channel](update-channel.md#publishing-a-release-to-the-channel).
- The channel manifest expires after 90 days (the channel expiry workflow opens an issue first): run the same two
  steps to re-sign it.
- A lost or stolen key: [update channel](update-channel.md#key-management).
- A bad release: publish a newer one. Clients never accept a lower sequence.

## Before pushing

This repository is public. The maintainer checks a change for private values before pushing it (public CI has no
`site.json`, so it can't):

```sh
bun packages/cli/scripts/leak-scan.ts --site <path to the private site.json>
```

It reports file, line and `site.json` key path, never the value.

## Plugin tables

```sh
bun packages/cli/scripts/plugin-catalog.ts --write .   # regenerate the tables in the docs
bun packages/cli/scripts/plugin-catalog.ts --check .   # what CI runs
```

## Building by hand

To build the same assets as the workflow by hand (Bun 1.4.4):

```sh
bun install --frozen-lockfile && bun run typecheck && bun run test
HX_VERSION=vX.Y.Z bun run release   # dist/release/hx-* and checksums.txt (at a commit tagged vX.Y.Z, HX_VERSION is optional)
(cd packages/sdk && npm pkg set version=X.Y.Z && npm pack --pack-destination ../../dist/release && git checkout package.json)
cp install.sh dist/release/ && (cd dist/release && sha256sum hx-linux-* hx-darwin-* hx-exec-sdk-*.tgz install.sh > checksums.txt)
gh release create vX.Y.Z dist/release/* --title "hx vX.Y.Z" --notes-file docs/releases/vX.Y.Z.md
```
