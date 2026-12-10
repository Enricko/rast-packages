#!/usr/bin/env bash
# Build the package archive by hand, the way the release workflow does:
#   <out dir>/rast-browser-<version>-linux-<arch>.tar.gz
# holding rast-browser/{bin/rast-browser, bin/rast-browser-stream, ui/app.js,
# ui/app.css, LICENSE, THIRD-PARTY-NOTICES.md}.
#
# Usage: scripts/package.sh <RAST checkout> [out dir]
#   <RAST checkout>  RAST with `npm ci` run in its frontend/ (the window's build)
# Needs the Rust toolchain in rust-toolchain.toml.
set -euo pipefail

here=$(cd "$(dirname "$0")/.." && pwd)
rast=${1:-}
out=${2:-$here/dist}
if [[ -z "$rast" ]]; then
  echo "usage: scripts/package.sh <RAST checkout> [out dir]" >&2
  exit 2
fi
mkdir -p "$out"
out=$(cd "$out" && pwd)
version=$(sed -n '/^\[workspace.package\]/,/^\[/s/^version = "\([^"]*\)"/\1/p' "$here/Cargo.toml")
test -n "$version"
arch=$(uname -m)

(cd "$here" && cargo build --release --locked --workspace)
"$here/scripts/build.sh" "$rast" "$here/ui-build"

stage=$(mktemp -d "${TMPDIR:-/tmp}/rast-browser-pkg.XXXXXX")
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/rast-browser/bin" "$stage/rast-browser/ui"
target=${CARGO_TARGET_DIR:-$here/target}/release
install -m 0755 "$target/rast-browser" "$target/rast-browser-stream" "$stage/rast-browser/bin/"
cp "$here/ui-build/app.js" "$here/ui-build/app.css" "$stage/rast-browser/ui/"
cp "$here/../../LICENSE" "$stage/rast-browser/LICENSE"
cp "$here/THIRD-PARTY-NOTICES.md" "$stage/rast-browser/THIRD-PARTY-NOTICES.md"

reported=$("$stage/rast-browser/bin/rast-browser" --version)
[[ "$reported" == "rast-browser $version "* ]] || { echo "unexpected version: $reported" >&2; exit 1; }
streamed=$("$stage/rast-browser/bin/rast-browser-stream" --version)
[[ "$streamed" == "rast-browser-stream $version "* ]] || { echo "unexpected version: $streamed" >&2; exit 1; }

archive="$out/rast-browser-${version}-linux-${arch}.tar.gz"
(cd "$stage" && tar --owner=0 --group=0 --numeric-owner -czf "$archive" rast-browser)
tar -tzf "$archive"
echo "wrote $archive"
