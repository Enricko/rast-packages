#!/bin/bash
# The package in a RAST of its own, driven by a real Chrome (on a server, as
# root): everything runs in one throwaway unit and is gone afterwards.
#   ONLY=tabs|people|real e2e/in-rast.sh <RAST checkout, built> <package archive> <out folder>
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
rast=$(cd "$1" && pwd)
archive=$(readlink -f "$2")
out=$3
mkdir -p "$out" && chmod 777 "$out"
exec systemd-run --quiet --pipe --wait --collect --unit="rast-browser-in-rast-$$" \
    -p DynamicUser=yes -p PrivateTmp=yes -p PrivateDevices=yes -p ProtectHome=tmpfs -p ProtectSystem=strict \
    -p MemoryMax=5G -p MemorySwapMax=0 -p Nice=5 -p RuntimeMaxSec="${MAX:-100}" \
    -p BindReadOnlyPaths="$here:/bt $rast:$rast $archive:/bt-package.tar.gz $here/../../icons/web-browser.svg:/bt-icon.svg" -p BindPaths="$out:/out" \
    -E HOME=/tmp -E SCREEN="$((100 + $$ % 900))" -E RAST="$rast/target/debug/rast" -E ONLY="${ONLY:-}" -E LOGS="${LOGS:-}" -E HEAD="${HEAD:-}" -E PICS="${PICS:-}" \
    /bin/bash /bt/e2e/in-rast-inner.sh
