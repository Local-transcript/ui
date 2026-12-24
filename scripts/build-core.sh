#!/usr/bin/env bash
# Build local-transcript-core (`ltcd` daemon + `ltc` CLI) for the app bundle
# (Tauri sidecars src-tauri/binaries/{ltcd,ltc}-<target-triple>[.exe]).
# The core revision is the one src-tauri/Cargo.toml pins for ltc-protocol, so
# the shell and the core it ships always speak the same protocol.
#
#   scripts/build-core.sh <rust-target-triple> [core rev]
#   CORE_OUT_DIR=<dir> puts the files there instead (CI caches them).
set -euo pipefail

TARGET="${1:?usage: build-core.sh <target-triple> [core rev]}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if command -v cygpath >/dev/null 2>&1; then ROOT="$(cygpath -u "$ROOT")"; fi
REV="${2:-$(sed -n 's/^ltc-protocol = .*rev = "\([0-9a-f]*\)".*/\1/p' "$ROOT/src-tauri/Cargo.toml")}"
[ -n "$REV" ] || { echo "No core rev pinned in src-tauri/Cargo.toml" >&2; exit 1; }
WORK="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/local-transcript-core-$REV"
if command -v cygpath >/dev/null 2>&1; then WORK="$(cygpath -u "$WORK")"; fi
OUT_DIR="${CORE_OUT_DIR:-$ROOT/src-tauri/binaries}"

if [ ! -d "$WORK/.git" ]; then
  rm -rf "$WORK"
  git init --quiet "$WORK"
  git -C "$WORK" remote add origin https://github.com/Local-transcript/core
fi
git -C "$WORK" fetch --quiet --depth 1 origin "$REV"
git -C "$WORK" checkout --quiet --force FETCH_HEAD

case "$TARGET" in
  *-apple-darwin) export MACOSX_DEPLOYMENT_TARGET=12.0 ;;
esac
EXT=""
case "$TARGET" in *-windows-*) EXT=".exe" ;; esac

# Windows: build the C runtime in. No installer brings VCRUNTIME140.dll, and a
# PC without it cannot start the core.
case "$TARGET" in
  *-windows-msvc) export RUSTFLAGS="${RUSTFLAGS:+$RUSTFLAGS }-C target-feature=+crt-static" ;;
esac
( cd "$WORK" && cargo build --release --locked --target "$TARGET" -p ltcd -p ltc )

mkdir -p "$OUT_DIR"
for bin in ltcd ltc; do
  cp "$WORK/target/$TARGET/release/$bin$EXT" "$OUT_DIR/$bin-$TARGET$EXT"
done
cp "$WORK/LICENSE" "$OUT_DIR/local-transcript-core-LICENSE.txt"
echo "core $REV → $OUT_DIR/{ltcd,ltc}-$TARGET$EXT"
