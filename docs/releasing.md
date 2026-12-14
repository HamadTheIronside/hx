# Releasing

**The tag is the version.** No `package.json` here carries a version. The release workflow builds the binaries
with the pushed tag's version (`hx version` and every plugin report it) and stamps it into the SDK tarball; the SDK
workflow stamps it before publishing `@hx-exec/sdk`, so the SDK always ships at the hx version. The site is built
from the same tag, with the plugin pages generated from that tag's catalog. `bun packages/cli/scripts/public-build.ts --print
channel-url` shows the update channel a release build embeds (derived from the trust root's repository).

Maintainers release with one command from the source tree, once the code and `docs/releases/vX.Y.Z.md` are on
`main`: `tools/bun apps/hx/cli/scripts/public-release.ts vX.Y.Z`. It creates the tag, waits for the workflows below,
signs the update channel on the maintainer's machine, publishes it, and verifies the downloads, npm and the site.
By hand, it is these steps:

1. Write the notes to `docs/releases/vX.Y.Z.md`.
2. Tag the commit on `main` and push the tag (this is the only place the version is written):

   ```sh
   git tag -a vX.Y.Z -m "hx vX.Y.Z" && git push origin vX.Y.Z
   ```

The [release workflow](../.github/workflows/release.yml) then tests, builds `hx-linux-x64`, `hx-linux-arm64` and
`hx-darwin-arm64` with `bun build --compile`, packs the SDK, writes `checksums.txt`, attests the build provenance and
publishes the GitHub release with `install.sh`.

After the release workflow succeeds for the tag, the [SDK publish workflow](../.github/workflows/publish-sdk.yml)
publishes `@hx-exec/sdk` to npm with trusted publishing (no stored token) unless that version is already there.
It needs the GitHub release, the `npm` environment and a trusted publisher configured on npmjs.com.

3. Publish the release to the [update channel](update-channel.md#publishing-a-release-to-the-channel): sign the
   attestation and manifest offline over the binaries the workflow published (`release-sign.ts` reads the version from the
   latest GitHub release and the next sequence from the channel), then run the release workflow by hand with them. It uploads them only after the client's own
   verification accepts them. Release builds compile in the derived channel URL, and the workflow fails if a binary
   does not report it.

The signing key never reaches GitHub; neither workflow can sign.

To build the same assets by hand (Bun 1.4.4):

```sh
bun install --frozen-lockfile && bun run typecheck && bun run test
HX_VERSION=vX.Y.Z bun run release   # dist/release/hx-* and checksums.txt (at a commit tagged vX.Y.Z, HX_VERSION is optional)
(cd packages/sdk && npm pkg set version=X.Y.Z && npm pack --pack-destination ../../dist/release && git checkout package.json)
cp install.sh dist/release/ && (cd dist/release && sha256sum hx-linux-* hx-darwin-* hx-exec-sdk-*.tgz install.sh > checksums.txt)
gh release create vX.Y.Z dist/release/* --title "hx vX.Y.Z" --notes-file docs/releases/vX.Y.Z.md
```

`packages/cli` (including its plugins and examples), `packages/contract`, `packages/test-support` and `packages/sdk/src` are exported from the
maintainer's source tree; send changes to them as pull requests here as usual and they are carried back.
