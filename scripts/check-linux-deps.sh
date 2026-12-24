#!/usr/bin/env bash
# Fails when a program or library in a Linux package needs a newer system than
# the oldest one the release promises (Ubuntu 22.04: glibc 2.35, GLIBCXX 3.4.30),
# or when the core in it does not start. Run it on that oldest system.
#
#   scripts/check-linux-deps.sh <folder with .deb/.rpm/.AppImage>
#
# Needs: objdump, bsdtar (libarchive-tools).
set -euo pipefail

DIR="$(cd "${1:?usage: check-linux-deps.sh <folder>}" && pwd)"
MAX_GLIBC=2.35
MAX_GLIBCXX=3.4.30
WORK="$(mktemp -d)"
trap 'rm -rf "${WORK:?}"' EXIT
fail=0

# newest <file> <prefix>: the highest version of that symbol set the file needs.
newest() {
  { objdump -T "$1" 2>/dev/null || true; } | { grep -oE "\(?$2_[0-9.]+" || true; } | sed "s/.*$2_//" | sort -uV | tail -1
}
newer_than() { [ -n "$1" ] && [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -1)" = "$1" ]; }

mapfile -t packages < <(find "$DIR" -type f \( -name '*.deb' -o -name '*.rpm' -o -name '*.AppImage' \) | sort)
[ ${#packages[@]} -gt 0 ] || { echo "::error::No Linux packages under $DIR: nothing was checked."; exit 1; }

for package in "${packages[@]}"; do
  name="$(basename "$package")"
  out="$WORK/$name"
  mkdir "$out"
  case "$name" in
    *.deb) bsdtar -xOf "$package" 'data.tar*' | bsdtar -xf - -C "$out" ;;
    *.rpm) bsdtar -xf "$package" -C "$out" ;;
    *.AppImage) chmod +x "$package"; ( cd "$out" && "$package" --appimage-extract >/dev/null ) ;;
  esac
  count=0
  while IFS= read -r -d '' file; do
    [ "$(head -c 4 "$file" | od -An -tx1 | tr -d ' ')" = 7f454c46 ] || continue
    count=$((count + 1))
    glibc="$(newest "$file" GLIBC)"
    glibcxx="$(newest "$file" GLIBCXX)"
    if newer_than "$glibc" "$MAX_GLIBC"; then
      echo "::error::$name: ${file#"$out"/} needs glibc $glibc, newer than $MAX_GLIBC"; fail=1
    fi
    if newer_than "$glibcxx" "$MAX_GLIBCXX"; then
      echo "::error::$name: ${file#"$out"/} needs GLIBCXX $glibcxx, newer than $MAX_GLIBCXX"; fail=1
    fi
  done < <(find "$out" -type f -print0)
  for bin in ltcd ltc; do
    program="$(find "$out" -type f -path "*/bin/$bin" | head -1)"
    if [ -z "$program" ]; then echo "::error::$name has no $bin"; fail=1; continue; fi
    if ! "$program" --version; then echo "::error::$name: $bin does not start"; fail=1; fi
    echo "  $bin needs glibc $(newest "$program" GLIBC)"
  done
  echo "== $name: $count programs and libraries checked"
done
exit "$fail"
