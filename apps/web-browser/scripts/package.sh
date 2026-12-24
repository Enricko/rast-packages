#!/usr/bin/env bash
# Build the package archive by hand, the way the release workflow does:
#   <out dir>/web-browser-<version>-linux-<arch>.tar.gz
# holding web-browser/{bin/rast-web-browser, ui/, site/, LICENSE,
# THIRD-PARTY-NOTICES.md}.
#
# Usage: scripts/package.sh <RAST checkout> [out dir]
#   <RAST checkout>  RAST at the commit in rast-commit.txt, with `npm ci` run
#                    in its frontend/ (the window's build)
# Needs the Rust toolchain in rust-toolchain.toml, and
# `npm ci --ignore-scripts` run in site/.
set -euo pipefail

here=$(cd "$(dirname "$0")/.." && pwd)
rast=${1:-}
out=${2:-$here/dist}
if [[ -z "$rast" ]]; then
  echo "usage: scripts/package.sh <RAST checkout> [out dir]" >&2
  exit 2
fi
if [[ ! -d "$here/site/node_modules" ]]; then
  echo "run \`npm ci --ignore-scripts\` in $here/site first" >&2
  exit 1
fi
mkdir -p "$out"
out=$(cd "$out" && pwd)
version=$(sed -n '0,/^version = /s/^version = "\([^"]*\)"/\1/p' "$here/Cargo.toml")
test -n "$version"
arch=$(uname -m)

(cd "$here" && cargo build --release --locked)
node "$here/scripts/build-site.mjs" "$here/site-build"
"$here/scripts/build-ui.sh" "$rast" "$here/ui-build"

stage=$(mktemp -d "${TMPDIR:-/tmp}/web-browser-pkg.XXXXXX")
trap 'rm -rf "$stage"' EXIT
package="$stage/web-browser"
mkdir -p "$package/bin" "$package/ui"
install -m 0755 "${CARGO_TARGET_DIR:-$here/target}/release/rast-web-browser" "$package/bin/rast-web-browser"
cp "$here/ui-build/app.js" "$here/ui-build/app.css" "$package/ui/"
cp -R "$here/site-build" "$package/site"
# The author's notice (AGPL-3.0-or-later), then the license's text.
{ cat "$here/LICENSE"; echo; cat "$here/../../LICENSE"; } > "$package/LICENSE"
cp "$here/THIRD-PARTY-NOTICES.md" "$package/THIRD-PARTY-NOTICES.md"

reported=$("$package/bin/rast-web-browser" --version)
[[ "$reported" == "rast-web-browser $version" ]] || { echo "unexpected version: $reported" >&2; exit 1; }
# Without RAST it says what it needs and stops.
if env -i "$package/bin/rast-web-browser" >"$stage/said.txt" 2>&1; then
  echo "the server started without RAST" >&2
  exit 1
fi
grep -q "RAST_APP_SOCKET is not set" "$stage/said.txt"
# Nobody outside gets more than the pages' own files: no test build, no maps.
if grep -rlq 'rastBrowser: *{' "$package/site"; then
  echo "site/ was built with --open, which is for tests alone" >&2
  exit 1
fi
if find "$package/site" -name '*.map' | grep -q .; then
  echo "site/ has source maps in it" >&2
  exit 1
fi

archive="$out/web-browser-${version}-linux-${arch}.tar.gz"
(cd "$stage" && tar --sort=name --owner=0 --group=0 --numeric-owner -czf "$archive" web-browser)
tar -tzf "$archive"
echo "wrote $archive"
