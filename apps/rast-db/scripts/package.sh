#!/usr/bin/env bash
# Build the package archive by hand, the way the release workflow does:
#   <out dir>/rast-db-<version>-linux-<arch>.tar.gz
# holding rast-db/{bin/rast-db, ui/app.js, ui/app.css, LICENSE,
# THIRD-PARTY-NOTICES.md}.
#
# Usage: scripts/package.sh <RAST checkout> [out dir]
#   <RAST checkout>  RAST at the commit in rast-commit.txt, with `npm ci` run
#                    in its frontend/ (the window's build)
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
version=$(sed -n '0,/^version = /s/^version = "\([^"]*\)"/\1/p' "$here/Cargo.toml")
test -n "$version"
arch=$(uname -m)

(cd "$here" && cargo build --release --locked --bin rast-db)
"$here/scripts/build-ui.sh" "$rast" "$here/ui-build"

stage=$(mktemp -d "${TMPDIR:-/tmp}/rast-db-pkg.XXXXXX")
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/rast-db/bin" "$stage/rast-db/ui"
target=${CARGO_TARGET_DIR:-$here/target}/release
install -m 0755 "$target/rast-db" "$stage/rast-db/bin/rast-db"
cp "$here/ui-build/app.js" "$here/ui-build/app.css" "$stage/rast-db/ui/"
# The author's notice (AGPL-3.0-or-later), then the license's text.
{ cat "$here/LICENSE"; echo; cat "$here/../../LICENSE"; } > "$stage/rast-db/LICENSE"
cp "$here/THIRD-PARTY-NOTICES.md" "$stage/rast-db/THIRD-PARTY-NOTICES.md"

reported=$("$stage/rast-db/bin/rast-db" --version)
[[ "$reported" == "rast-db $version" ]] || { echo "unexpected version: $reported" >&2; exit 1; }
# Without RAST it says what it needs and stops.
if env -i "$stage/rast-db/bin/rast-db" >"$stage/said.txt" 2>&1; then
  echo "the server started without RAST" >&2
  exit 1
fi
grep -q "RAST_APP_SOCKET is not set" "$stage/said.txt"

archive="$out/rast-db-${version}-linux-${arch}.tar.gz"
(cd "$stage" && tar --owner=0 --group=0 --numeric-owner -czf "$archive" rast-db)
tar -tzf "$archive"
echo "wrote $archive"
