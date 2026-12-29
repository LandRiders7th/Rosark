#!/usr/bin/env bash
# Render .SRCINFO from a PKGBUILD without needing makepkg (used by CI and
# handy for local checks on non-Arch machines).
set -euo pipefail

pkgbuild="${1:?usage: aur-srcinfo.sh PKGBUILD}"
# shellcheck disable=SC1090
source "$pkgbuild"

emit_list() {
  local key="$1"
  shift
  local item
  for item in "$@"; do
    printf '\t%s = %s\n' "$key" "$item"
  done
}

printf 'pkgbase = %s\n' "$pkgname"
printf '\tpkgdesc = %s\n' "$pkgdesc"
printf '\tpkgver = %s\n' "$pkgver"
printf '\tpkgrel = %s\n' "$pkgrel"
printf '\turl = %s\n' "$url"
emit_list arch "${arch[@]}"
emit_list license "${license[@]}"
emit_list depends "${depends[@]}"
if ((${#optdepends[@]})); then
  emit_list optdepends "${optdepends[@]}"
fi
if declare -p provides >/dev/null 2>&1 && ((${#provides[@]})); then
  emit_list provides "${provides[@]}"
fi
if declare -p conflicts >/dev/null 2>&1 && ((${#conflicts[@]})); then
  emit_list conflicts "${conflicts[@]}"
fi
emit_list source "${source[@]}"
emit_list sha256sums "${sha256sums[@]}"
printf '\npkgname = %s\n' "$pkgname"
