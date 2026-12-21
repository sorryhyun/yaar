#!/usr/bin/env bash
# Put Claude Code where Termux can run it, and print the path to it.
#
# The Agent SDK ships glibc and musl `claude` binaries only, and Android has neither libc.
# YAAR used to extract the JavaScript inside and run it on Android's Bun, but recent builds
# carry compiled code only (seen in 2.1.354: every source entry is empty). So the glibc build
# runs as it is, on the glibc that Termux packages (`glibc-repo`), with its interpreter
# pointed there (patch-elf-interpreter.ts).
#
# That needs Termux from F-Droid or GitHub. The Google Play build targets a newer Android API,
# under which Android refuses to execute a glibc program from the app's own storage.
#
# Cached per SDK version and architecture: a no-op after the first call, and done again
# only when the SDK is bumped. Two callers, for one reason each — install.sh calls it so
# the big download lands while the user is already waiting on the installer rather
# than on a first launch that looks hung, and start-termux.sh calls it so a phone that
# installed some other way, or whose SDK has since moved, still starts.
#
# Progress goes to stderr; the path to the `claude` wrapper is the only thing on stdout.
#
# Usage:
#   CLAUDE_CODE_PATH="$(scripts/dev/ensure-claude-android.sh)"

set -euo pipefail

cd "$(dirname "$0")/../.."

case "${TERMUX_VERSION:-}" in
  googleplay.*)
    echo "This is Termux from Google Play, where Android blocks the Claude Code binary." >&2
    echo "Install Termux from F-Droid or GitHub instead:" >&2
    echo "  https://github.com/sorryhyun/yaar/blob/main/docs/guides/termux.md#moving-from-the-google-play-termux" >&2
    exit 1
    ;;
esac

case "$(uname -m)" in
  aarch64 | arm64) arch=arm64 loader=ld-linux-aarch64.so.1 ;;
  x86_64) arch=x64 loader=ld-linux-x86-64.so.2 ;;
  *)
    echo "Unsupported CPU $(uname -m)" >&2
    exit 1
    ;;
esac

glibc="$PREFIX/glibc"
if [ ! -e "$glibc/lib/$loader" ]; then
  echo "Installing glibc for Claude Code (pkg: glibc-repo, glibc)..." >&2
  # Only the C library: what it recommends (glibc-runner) brings a 400 MB glibc userland.
  # stdin is closed because install.sh may itself be the stdin, under `curl | bash`.
  {
    pkg install -y glibc-repo &&
      apt-get update &&
      apt-get install -y --no-install-recommends glibc
  } < /dev/null >&2
fi

# Termux's glibc reads its resolver config under its own prefix, and the package does not put
# one there. Without it every lookup times out, which looks like a Claude that never answers.
if [ ! -e "$glibc/etc/resolv.conf" ]; then
  mkdir -p "$glibc/etc"
  ln -sf "$PREFIX/etc/resolv.conf" "$glibc/etc/resolv.conf"
fi

sdk_version="$(bun -e "console.log(require('./packages/server/node_modules/@anthropic-ai/claude-agent-sdk/package.json').version)")"
cache="${XDG_CACHE_HOME:-$HOME/.cache}/yaar/claude/${sdk_version}-${arch}"

if [ ! -x "$cache/claude" ]; then
  pkg="claude-agent-sdk-linux-${arch}"
  echo "Downloading Claude Code for SDK ${sdk_version} into ${cache}" >&2
  echo "  (~160MB, 350MB on disk — this is the one big download; later starts reuse it)" >&2
  mkdir -p "$(dirname "$cache")"
  # Beside the cache rather than in $TMPDIR, so the finished directory is one rename.
  tmp="$(mktemp -d "$cache.XXXXXX")"
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL "https://registry.npmjs.org/@anthropic-ai/${pkg}/-/${pkg}-${sdk_version}.tgz" |
    tar xz -C "$tmp"
  mkdir "$tmp/bin"
  mv "$tmp/package/claude" "$tmp/bin/claude"
  rm -rf "$tmp/package"
  chmod +x "$tmp/bin/claude"
  bun scripts/dev/patch-elf-interpreter.ts "$tmp/bin/claude" "$glibc/lib/$loader" >&2

  # LD_PRELOAD is termux-exec, a bionic library: glibc's loader dies on it. The version is
  # the SDK's to pick, so the CLI must not update itself.
  cat > "$tmp/claude" <<WRAPPER
#!$PREFIX/bin/sh
unset LD_PRELOAD
export DISABLE_AUTOUPDATER=1
exec "$cache/bin/claude" "\$@"
WRAPPER
  chmod +x "$tmp/claude"

  if ! (unset LD_PRELOAD && "$tmp/bin/claude" --version > /dev/null); then
    echo "Claude Code was downloaded but does not run on this phone (error above)." >&2
    exit 1
  fi
  rm -rf "$cache"
  mv "$tmp" "$cache"
  chmod 755 "$cache"
  trap - EXIT
fi

echo "$cache/claude"
