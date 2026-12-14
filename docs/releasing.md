# Releasing

1. Set `version` in `packages/cli/package.json` (and `packages/sdk/package.json` when the SDK changed).
2. Write the notes to `docs/releases/vX.Y.Z.md`.
3. Tag the commit on `main` and push the tag:

   ```sh
   git tag -a vX.Y.Z -m "hx vX.Y.Z" && git push origin vX.Y.Z
   ```

The [release workflow](../.github/workflows/release.yml) then tests, builds `hx-linux-x64`, `hx-linux-arm64` and
`hx-darwin-arm64` with `bun build --compile`, packs the SDK, writes `checksums.txt`, attests the build provenance and
publishes the GitHub release with `install.sh`.

To build the same assets by hand (Bun 1.4.4):

```sh
bun install --frozen-lockfile && bun run typecheck && bun run test
HX_VERSION=X.Y.Z bun run release                       # dist/release/hx-* and checksums.txt
(cd packages/sdk && npm pack --pack-destination ../../dist/release)
cp install.sh dist/release/ && (cd dist/release && sha256sum hx-linux-* hx-darwin-* hx-exec-sdk-*.tgz install.sh > checksums.txt)
gh release create vX.Y.Z dist/release/* --title "hx vX.Y.Z" --notes-file docs/releases/vX.Y.Z.md
```

`packages/cli`, `packages/contract`, `packages/test-support` and `packages/sdk/src` are exported from the
maintainer's source tree; send changes to them as pull requests here as usual and they are carried back.
