#!/usr/bin/env bash
# Build RAST Web's window files into ui-build/ (the package's ui/ folder):
#   ui-build/app.js, app.css   the window (RAST's build-app.mjs)
#   ui-build/worker.js          the window's worker (hosts the page workers)
#   ui-build/page.js            a page's worker: the engine's glue and the
#                               page runtime (ui/page/, bundled)
#   ui-build/engine/            the engine (Blitz, WebAssembly)
#   ui-build/fonts/             the fonts pages fall back to
#
# Usage: scripts/build.sh <RAST checkout> [out dir] [--check]
#   <RAST checkout>  RAST with `npm ci` run in its frontend/
#   --check          type-check and test the window only
# Needs the Rust toolchain in rust-toolchain.toml (wasm32 target) and
# wasm-bindgen-cli at the version in engine/Cargo.toml (WASM_BINDGEN=path).
set -euo pipefail

here=$(cd "$(dirname "$0")/.." && pwd)
rast="" out="$here/ui-build" check=0
for arg in "$@"; do
  case "$arg" in
    --check) check=1 ;;
    -h | --help) sed -n '2,13p' "$0"; exit 0 ;;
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

# --- the window, type-checked and tested with RAST's frontend
work=$(mktemp -d "${TMPDIR:-/tmp}/rast-web-ui.XXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir "$work/frontend"
(cd "$rast/frontend" && tar --exclude=./node_modules --exclude=./dist -cf - .) | (cd "$work/frontend" && tar -xf -)
ln -s "$rast/frontend/node_modules" "$work/frontend/node_modules"
mkdir -p "$work/frontend/src/apps/rastweb"
cp "$here"/ui/*.ts "$here"/ui/*.css "$work/frontend/src/apps/rastweb/"
find "$work/frontend/tests" -maxdepth 1 -name '*.test.ts' -delete
cp "$here"/ui-tests/*.test.ts "$work/frontend/tests/"
(cd "$work/frontend" && npx tsc --noEmit -p . && node tests/run.mjs)
# The page runtime's own module loader (plain JavaScript, Node's runner).
node --test "$here/ui-tests/ownmodules.test.mjs" >/dev/null || node --test "$here/ui-tests/ownmodules.test.mjs"
if [[ "$check" == 1 ]]; then
  exit 0
fi
(cd "$work/frontend" && node scripts/build-app.mjs src/apps/rastweb/package.ts "$out")

# --- the engine: Rust → WebAssembly (SIMD) → wasm-bindgen glue
bindgen=${WASM_BINDGEN:-wasm-bindgen}
want=$(sed -n 's/^wasm-bindgen = "=\(.*\)"/\1/p' "$here/engine/Cargo.toml")
have=$("$bindgen" --version | awk '{print $2}')
if [[ "$want" != "$have" ]]; then
  echo "wasm-bindgen $want is needed ($bindgen is $have): cargo install wasm-bindgen-cli --version $want" >&2
  exit 1
fi
(cd "$here" && RUSTFLAGS="-C target-feature=+simd128" cargo build -p rast-web-engine --release --locked --target wasm32-unknown-unknown)
rm -rf "$out/engine"
"$bindgen" --target no-modules --no-typescript --out-dir "$work/engine" --out-name rast_web_engine \
  "${CARGO_TARGET_DIR:-$here/target}/wasm32-unknown-unknown/release/rast_web_engine.wasm"
mkdir -p "$out/engine"
cp "$work/engine/rast_web_engine_bg.wasm" "$out/engine/"

# --- a page's worker: the glue and the runtime in one function, so the
# page's scripts see neither
# RAST_WEB_FORCE_SCRIPTS=data|eval (test builds only) runs page scripts the
# way browsers that load no `blob:` script in a page's worker do.
force=()
if [ -n "${RAST_WEB_FORCE_SCRIPTS:-}" ]; then
  force=("--define:RAST_FORCE_SCRIPTS=\"$RAST_WEB_FORCE_SCRIPTS\"")
  echo "test build: page scripts run as with no blob: addresses ($RAST_WEB_FORCE_SCRIPTS)" >&2
fi
"$rast/frontend/node_modules/.bin/esbuild" "$here/ui/page/main.js" --bundle --format=iife --target=es2022 \
  --minify --keep-names --legal-comments=none --log-level=warning "${force[@]}" --outfile="$work/runtime.js"
{
  # es-module-lexer and acorn (MIT) are bundled into the runtime: their
  # notices come first.
  printf '/*! es-module-lexer 1.7.0 (ui/page/vendor/es-module-lexer.js)\n'
  sed 's/\*\//* \//g' "$here/ui/page/vendor/es-module-lexer.LICENSE"
  printf '*/\n/*! acorn 8.19.0 (ui/page/vendor/acorn.mjs)\n'
  sed 's/\*\//* \//g' "$here/ui/page/vendor/acorn.LICENSE"
  printf '*/\n(function () {\n"use strict";\n'
  cat "$work/engine/rast_web_engine.js"
  printf '\n'
  cat "$work/runtime.js"
  printf '\n})();\n//# sourceURL=rast-web-page.js\n'
} > "$out/page.js"

# --- the window's worker and the fonts
cp "$here/ui/worker.js" "$out/worker.js"
rm -rf "$out/fonts"
mkdir -p "$out/fonts"
cp "$here"/fonts/*.ttf "$here/fonts/LICENSE" "$out/fonts/"
for f in app.js app.css worker.js page.js engine/rast_web_engine_bg.wasm; do test -s "$out/$f"; done
du -sh "$out" | awk '{print "built " $2 " (" $1 ")"}'
