#!/usr/bin/env bash
set -euo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)
cd "$repo"

version=$(sed -n 's/^version = "\(.*\)"$/\1/p' Cargo.toml | head -n 1)
case "$(uname -m)" in
  x86_64 | amd64) arch=x86_64 ;;
  aarch64 | arm64) arch=aarch64 ;;
  *) echo "Unsupported arch: $(uname -m)" >&2; exit 1 ;;
esac

cargo build --release
node --check ui/app.js

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/rast-db/bin" "$work/rast-db/ui"
install -m 0755 target/release/rast-db "$work/rast-db/bin/rast-db"
install -m 0644 ui/app.js ui/app.css "$work/rast-db/ui/"
install -m 0644 LICENSE "$work/rast-db/LICENSE"

"$work/rast-db/bin/rast-db" --version

mkdir -p dist
archive="rast-db-${version}-linux-${arch}.tar.gz"
tar --owner=0 --group=0 --numeric-owner --sort=name -C "$work" -czf "dist/$archive" rast-db
tar -tzvf "dist/$archive"
(cd dist && sha256sum "$archive" > "$archive.sha256" && cat "$archive.sha256")
