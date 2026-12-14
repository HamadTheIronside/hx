#!/bin/sh
# Install hx for the current user: download the release binary for this machine, verify it against the
# release's checksums.txt, and put it in ~/.local/bin. Never uses sudo.
#
#   curl -fsSL https://github.com/HamadTheIronside/hx/releases/latest/download/install.sh | sh
#
# Environment:
#   HX_VERSION      release to install, e.g. 0.1.0 (default: the latest release)
#   HX_INSTALL_DIR  where to put hx (default: ~/.local/bin)
#   HX_DOWNLOAD_URL base URL holding the release assets (default: the GitHub release)
set -eu

repo="HamadTheIronside/hx"
dir="${HX_INSTALL_DIR:-${HOME:?HOME is not set}/.local/bin}"

fail() { printf 'hx install: %s\n' "$1" >&2; exit 1; }

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64 | Linux-amd64) asset="hx-linux-x64" ;;
  Linux-aarch64 | Linux-arm64) asset="hx-linux-arm64" ;;
  Darwin-arm64) asset="hx-darwin-arm64" ;;
  *) fail "no release binary for $(uname -s) $(uname -m); builds exist for Linux x64, Linux arm64 and macOS arm64" ;;
esac

if [ -n "${HX_DOWNLOAD_URL:-}" ]; then base="${HX_DOWNLOAD_URL%/}"
elif [ -n "${HX_VERSION:-}" ]; then base="https://github.com/$repo/releases/download/v${HX_VERSION#v}"
else base="https://github.com/$repo/releases/latest/download"
fi

if command -v sha256sum >/dev/null 2>&1; then sha256() { sha256sum "$1" | cut -d ' ' -f 1; }
elif command -v shasum >/dev/null 2>&1; then sha256() { shasum -a 256 "$1" | cut -d ' ' -f 1; }
else fail "need sha256sum or shasum to verify the download"
fi

if command -v curl >/dev/null 2>&1; then fetch() { curl -fsSL --proto '=https,file' -o "$2" "$1"; }
elif command -v wget >/dev/null 2>&1; then fetch() { wget -q -O "$2" "$1"; }
else fail "need curl or wget to download hx"
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT INT TERM

printf 'Downloading %s from %s\n' "$asset" "$base"
fetch "$base/$asset" "$tmp/$asset" || fail "could not download $base/$asset"
fetch "$base/checksums.txt" "$tmp/checksums.txt" || fail "could not download $base/checksums.txt"

want="$(awk -v name="$asset" '$2 == name { print $1 }' "$tmp/checksums.txt")"
[ -n "$want" ] || fail "checksums.txt has no entry for $asset"
got="$(sha256 "$tmp/$asset")"
[ "$got" = "$want" ] || fail "checksum mismatch for $asset (expected $want, got $got); nothing was installed"

mkdir -p "$dir" || fail "could not create $dir"
chmod 755 "$tmp/$asset"
# Stage beside the target, then rename: a running hx is never left half-written.
cp "$tmp/$asset" "$dir/.hx.new" || fail "could not write to $dir"
mv -f "$dir/.hx.new" "$dir/hx"

printf 'Installed %s to %s/hx\n' "$("$dir/hx" version 2>/dev/null || echo hx)" "$dir"
case ":$PATH:" in
  *":$dir:"*) ;;
  # The profile line must keep $PATH literal.
  # shellcheck disable=SC2016
  *) printf '%s is not on your PATH. Add this line to your shell profile:\n  export PATH="%s:$PATH"\n' "$dir" "$dir" ;;
esac
printf 'Next: hx nodes, or hx host on a machine that should serve commands. Docs: https://hamadtheironside.github.io/hx/docs/quickstart/\n'
