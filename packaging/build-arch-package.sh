#!/bin/sh
# Builds an Arch package of the committed HEAD of this checkout into dist/.
# Install it with: sudo pacman -U dist/warloader3-*.pkg.tar.zst
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
if [ -n "$(git -C "$root" status --porcelain --untracked-files=no)" ]; then
  echo "Note: uncommitted changes are not included; the package is built from the last commit." >&2
fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
sed "s|\${startdir%/packaging/local}|$root|" "$root/packaging/local/PKGBUILD" > "$work/PKGBUILD"
cd "$work"
makepkg -f --nodeps "$@"
mkdir -p "$root/dist"
cp -v "$work"/warloader3-*.pkg.tar.zst "$root/dist/"
