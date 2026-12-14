# Releasing

**Status:** v0.1.0 is the only release. 0.2.0 is on `main`, ready to tag and not tagged: the notes are in
[`docs/releases/v0.2.0.md`](releases/v0.2.0.md), and it ships with [signed updates](update-channel.md), whose keys
exist and are embedded. Its first channel manifest (sequence 1) is signed and published after the tag, as step 4
below.

**One version.** `packages/cli/package.json`'s `version` is the release version. The maintainer's export writes it
there and into `packages/sdk/package.json` and `bun.lock` (the SDK ships in lockstep); plugins report the build
version. The tag must equal it, and the release and SDK workflows refuse a mismatch. Nothing else repeats it:
`bun packages/cli/scripts/public-build.ts --print release-version` shows it, and `--print channel-url` the update
channel a release build embeds (derived from the trust root's repository).

1. Export with the new version (or, for a change made here, set `version` in `packages/cli/package.json` and
   `packages/sdk/package.json` together).
2. Write the notes to `docs/releases/vX.Y.Z.md`.
3. Tag the commit on `main` and push the tag:

   ```sh
   git tag -a vX.Y.Z -m "hx vX.Y.Z" && git push origin vX.Y.Z
   ```

The [release workflow](../.github/workflows/release.yml) then tests, builds `hx-linux-x64`, `hx-linux-arm64` and
`hx-darwin-arm64` with `bun build --compile`, packs the SDK, writes `checksums.txt`, attests the build provenance and
publishes the GitHub release with `install.sh`.

The same tag runs the [SDK publish workflow](../.github/workflows/publish-sdk.yml), which publishes
`@hx-exec/sdk` to npm with trusted publishing (no stored token) unless that version is already there. It
needs the `npm` environment and a trusted publisher configured on npmjs.com.

4. Publish the release to the [update channel](update-channel.md#publishing-a-release-to-the-channel): sign the
   attestation and manifest offline over the binaries the workflow published (raise `--sequence` by one; v0.2.0 is
   sequence 1), then run the release workflow by hand with them. It uploads them only after the client's own
   verification accepts them. Release builds compile in the derived channel URL, and the workflow fails if a binary
   does not report it.

The signing key never reaches GitHub; neither workflow can sign.

To build the same assets by hand (Bun 1.4.4):

```sh
bun install --frozen-lockfile && bun run typecheck && bun run test
bun run release            # dist/release/hx-* and checksums.txt, at package.json's version with the derived channel
(cd packages/sdk && npm pack --pack-destination ../../dist/release)
cp install.sh dist/release/ && (cd dist/release && sha256sum hx-linux-* hx-darwin-* hx-exec-sdk-*.tgz install.sh > checksums.txt)
gh release create vX.Y.Z dist/release/* --title "hx vX.Y.Z" --notes-file docs/releases/vX.Y.Z.md
```

`packages/cli` (including its plugins and examples), `packages/contract`, `packages/test-support` and `packages/sdk/src` are exported from the
maintainer's source tree; send changes to them as pull requests here as usual and they are carried back.
