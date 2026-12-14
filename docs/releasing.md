# Releasing

**Status:** v0.1.0 is the only release. 0.2.0 is on `main` and not tagged. Before tagging it: write
`docs/releases/v0.2.0.md`, bump `packages/sdk/package.json` (the SDK changed since 0.1.0) and decide whether
it ships with [update signing](update-channel.md), whose keys do not exist yet.

1. Set `version` in `packages/cli/package.json` (and `packages/sdk/package.json` when the SDK changed).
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

Neither workflow signs or publishes the [update channel](update-channel.md); that is a separate, manual step.

To build the same assets by hand (Bun 1.4.4):

```sh
bun install --frozen-lockfile && bun run typecheck && bun run test
HX_VERSION=X.Y.Z bun run release                       # dist/release/hx-* and checksums.txt
(cd packages/sdk && npm pack --pack-destination ../../dist/release)
cp install.sh dist/release/ && (cd dist/release && sha256sum hx-linux-* hx-darwin-* hx-exec-sdk-*.tgz install.sh > checksums.txt)
gh release create vX.Y.Z dist/release/* --title "hx vX.Y.Z" --notes-file docs/releases/vX.Y.Z.md
```

`packages/cli` (including its plugins and examples), `packages/contract`, `packages/test-support` and `packages/sdk/src` are exported from the
maintainer's source tree; send changes to them as pull requests here as usual and they are carried back.
