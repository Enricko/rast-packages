#!/usr/bin/env bash
# Build RAST Browser's window files into ui-build/ (the package's ui/ folder):
#   ui-build/app.js, app.css   the window (RAST's build-app.mjs)
#
# Usage: scripts/build.sh <RAST checkout> [out dir] [--check]
#   <RAST checkout>  RAST with `npm ci` run in its frontend/
#   --check          type-check and test the window only
set -euo pipefail

here=$(cd "$(dirname "$0")/.." && pwd)
rast="" out="$here/ui-build" check=0
for arg in "$@"; do
  case "$arg" in
    --check) check=1 ;;
    -h | --help) sed -n '2,8p' "$0"; exit 0 ;;
    *) if [[ -z "$rast" ]]; then rast="$arg"; else out="$arg"; fi ;;
  esac
done
if [[ -z "$rast" || ! -f "$rast/frontend/scripts/build-app.mjs" ]]; then
  echo "usage: scripts/build.sh <RAST checkout> [out dir] [--check]" >&2
  exit 2
fi
rast=$(cd "$rast" && pwd)
if [[ ! -d "$rast/frontend/node_modules" ]]; then
  echo "run \`npm ci\` in $rast/frontend first" >&2
  exit 1
fi
mkdir -p "$out"
out=$(cd "$out" && pwd)

# The window, type-checked and tested inside a copy of RAST's frontend (the
# checkout itself stays untouched).
work=$(mktemp -d "${TMPDIR:-/tmp}/rast-browser-ui.XXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir "$work/frontend"
(cd "$rast/frontend" && tar --exclude=./node_modules --exclude=./dist -cf - .) | (cd "$work/frontend" && tar -xf -)
ln -s "$rast/frontend/node_modules" "$work/frontend/node_modules"
mkdir -p "$work/frontend/src/apps/rastbrowser"
cp "$here"/ui/*.ts "$here"/ui/*.css "$work/frontend/src/apps/rastbrowser/"
find "$work/frontend/tests" -maxdepth 1 -name '*.test.ts' -delete
cp "$here"/ui-tests/*.test.ts "$work/frontend/tests/"
(cd "$work/frontend" && npx tsc --noEmit -p . && node tests/run.mjs)
if [[ "$check" == 1 ]]; then
  exit 0
fi
(cd "$work/frontend" && node scripts/build-app.mjs src/apps/rastbrowser/package.ts "$out")
for f in app.js app.css; do test -s "$out/$f"; done
du -sh "$out" | awk '{print "built " $2 " (" $1 ")"}'
