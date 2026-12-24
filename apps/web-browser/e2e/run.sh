#!/bin/sh
# Run the tests in a real Chrome (BROWSER=firefox: in Firefox), in a unit of their own on a server (as
# root) or as they are elsewhere:
#   sh e2e/run.sh [test file ...]
# Needs `scripts/build-site.mjs` and `cargo build --release` first.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
[ $# -gt 0 ] || set -- pages.test.mjs
if [ "$(id -u)" != 0 ]; then
    cd "$here/e2e"
    exec node --test --test-reporter=spec "$@"
fi
exec systemd-run --quiet --pipe --wait --collect --unit="rast-browser-e2e-$$" \
    -p DynamicUser=yes -p PrivateTmp=yes -p PrivateDevices=yes -p ProtectHome=yes -p ProtectSystem=strict \
    -p MemoryMax=3G -p MemorySwapMax=0 -p Nice=5 -p RuntimeMaxSec="${MAX:-90}" \
    -p BindReadOnlyPaths="$here:/bt" -p WorkingDirectory=/bt/e2e -E HOME=/tmp -E ONLY="${ONLY:-}" -E LOGS="${LOGS:-}" -E BROWSER="${BROWSER:-}" \
    /usr/bin/node --test --test-reporter=spec "$@"
