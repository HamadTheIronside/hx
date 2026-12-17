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
printf 'Checksum verified: %s matches checksums.txt (sha256 %s)\n' "$asset" "$got"

mkdir -p "$dir" || fail "could not create $dir"
chmod 755 "$tmp/$asset"
# Stage beside the target, then rename: a running hx is never left half-written.
cp "$tmp/$asset" "$dir/.hx.new" || fail "could not write to $dir"
mv -f "$dir/.hx.new" "$dir/hx"

printf 'Installed %s to %s/hx\n' "$("$dir/hx" version 2>/dev/null || echo hx)" "$dir"

# Name the directory the way a profile line should: $HOME stays literal, and ~ is shown as typed.
tilde="~"
case "$dir" in
  "$HOME"/*) shown="\$HOME/${dir#"$HOME"/}"; shown_tilde="$tilde/${dir#"$HOME"/}" ;;
  *) shown="$dir"; shown_tilde="$dir" ;;
esac

# hx resolves in a new shell only if its directory is on PATH and no other hx comes first.
found="$(command -v hx 2>/dev/null || true)"
if [ "$found" = "$dir/hx" ]; then
  cmd="hx"
else
  cmd="$shown_tilde/hx"
  case "${SHELL##*/}" in
    zsh) profile="$tilde/.zshrc"; line="export PATH=\"$shown:\$PATH\"" ;;
    bash) if [ "$(uname -s)" = Darwin ]; then profile="$tilde/.bash_profile"; else profile="$tilde/.bashrc"; fi
          line="export PATH=\"$shown:\$PATH\"" ;;
    fish) profile=""; line="fish_add_path $shown_tilde" ;;
    *) profile="$tilde/.profile"; line="export PATH=\"$shown:\$PATH\"" ;;
  esac
  printf '\n'
  if [ -n "$found" ]; then
    printf 'Another hx comes first on your PATH (%s), so typing hx will not run the one just installed.\n' "$found"
  else
    printf '%s is not on your PATH, so typing hx will not work yet.\n' "$dir"
  fi
  if [ -n "$profile" ]; then
    printf 'To fix it, run this, then open a new terminal:\n  echo '\''%s'\'' >> %s\n' "$line" "$profile"
  else
    printf 'To fix it, run this, then open a new terminal:\n  %s\n' "$line"
  fi
  printf 'Until then, run hx by its full path, as below.\n'
fi

tailscale=""
if command -v tailscale >/dev/null 2>&1 || [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]; then tailscale=1; fi
printf '\nNext, on every machine you want to include:\n'
if [ -n "$tailscale" ]; then
  printf '  1. Be signed in to Tailscale as the same user. %s init checks this and signs you in (%s init --dry-run shows the steps first).\n' "$cmd" "$cmd"
else
  printf '  1. Install Tailscale and sign in as the same user. Tailscale is not installed here: %s init installs it and signs you in (%s init --dry-run shows the steps first).\n' "$cmd" "$cmd"
fi
printf '  2. %s host on a machine that should serve commands, then %s nodes on another to see it.\n' "$cmd" "$cmd"
printf 'Docs: https://hamadtheironside.github.io/hx/docs/quickstart/\n'
