#!/bin/sh
# Download one pinned file for an image build and check it against its SHA-256.
#
#   fetch-pinned.sh <manifest> <section> <name> <platform> <out>
#
# <manifest> is packages/code-facts/toolchain.json, the one place every image
# download is pinned. The entry `.<section>.<name>` carries `version`,
# `sources.<platform>` (a URL; `${version}` is expanded) and
# `sha256.<platform>` (64 lowercase hex). The file is written to <out> only when
# its digest matches; an entry with no source or no well-formed digest for the
# platform, a failed download or a different digest exits non-zero and leaves
# nothing at <out>.
#
# Bumping a pin: change `version` in toolchain.json, then replace each
# `sha256.<platform>` with the digest of the new release asset (the project's
# own checksum file, or `sha256sum` of the downloaded asset), and rebuild the
# images. A stale digest fails the build here, never installs.
set -eu

if [ "$#" -ne 5 ]; then
  echo "usage: fetch-pinned.sh <manifest> <section> <name> <platform> <out>" >&2
  exit 2
fi
manifest=$1
section=$2
name=$3
platform=$4
out=$5

field() {
  jq -er --arg s "$section" --arg n "$name" --arg p "$platform" "$1" "$manifest"
}

if ! url=$(field '.[$s][$n].sources[$p] | strings'); then
  echo "fetch-pinned: no source for $section.$name on $platform" >&2
  exit 1
fi
if ! digest=$(field '.[$s][$n].sha256[$p] | strings'); then
  echo "fetch-pinned: no sha256 pin for $section.$name on $platform" >&2
  exit 1
fi
case $digest in
  *[!0-9a-f]*) echo "fetch-pinned: malformed sha256 pin for $section.$name on $platform" >&2; exit 1 ;;
esac
if [ "${#digest}" -ne 64 ]; then
  echo "fetch-pinned: malformed sha256 pin for $section.$name on $platform" >&2
  exit 1
fi
version=$(jq -r --arg s "$section" --arg n "$name" '.[$s][$n].version // ""' "$manifest")
case $version in
  *[!0-9A-Za-z.+-]*) echo "fetch-pinned: malformed version for $section.$name" >&2; exit 1 ;;
esac
url=$(printf '%s' "$url" | sed "s/\${version}/$version/g")

partial="$out.partial"
rm -f "$partial"
trap 'rm -f "$partial"' EXIT
if ! curl -fsSL --retry 3 -o "$partial" "$url"; then
  echo "fetch-pinned: download failed: $url" >&2
  exit 1
fi
if ! printf '%s  %s\n' "$digest" "$partial" | sha256sum -c - >/dev/null 2>&1; then
  echo "fetch-pinned: sha256 mismatch for $section.$name on $platform ($url)" >&2
  exit 1
fi
mv "$partial" "$out"
trap - EXIT
