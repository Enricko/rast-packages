#!/bin/sh
# Real websites in the browser's page, on this server (as root):
#   sh e2e/look.sh <seconds for each> <url> ...
# HEAD=1 for a screen and sound. Pictures land in $OUT.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
out=${OUT:?set OUT to an empty folder}
mkdir -p "$out" && chmod 777 "$out"
inner='exec /usr/bin/node /bt/e2e/look.mjs /out "$@"'
if [ -n "${HEAD:-}" ]; then
    inner='mkdir -p /tmp/run /tmp/.X11-unix; chmod 700 /tmp/run
    __EGL_VENDOR_LIBRARY_DIRS=/nonexistent Xvfb ":$SCREEN" -screen 0 1280x800x24 -nolisten tcp >/dev/null 2>&1 &
    pulseaudio -n --daemonize=no --exit-idle-time=-1 --use-pid-file=no -L "module-native-protocol-unix socket=/tmp/pulse.sock auth-anonymous=1" -L "module-null-sink sink_name=out" >/dev/null 2>&1 &
    sleep 1.5; export DISPLAY=":$SCREEN" PULSE_SERVER=unix:/tmp/pulse.sock LIBGL_ALWAYS_SOFTWARE=1 NO_AT_BRIDGE=1
    export DBUS_SESSION_BUS_ADDRESS=disabled:
    exec /usr/bin/node /bt/e2e/look.mjs /out "$@"'
fi
exec systemd-run --quiet --pipe --wait --collect --unit="rast-browser-look-$$" \
    -p DynamicUser=yes -p PrivateTmp=yes -p PrivateDevices=yes -p ProtectHome=yes -p ProtectSystem=strict \
    -p MemoryMax=4G -p MemorySwapMax=0 -p Nice=5 -p RuntimeMaxSec="${MAX:-90}" \
    -p BindReadOnlyPaths="$here:/bt" -p BindPaths="$out:/out" -E HOME=/tmp -E SCREEN="$((100 + $$ % 900))" -E XDG_RUNTIME_DIR=/tmp/run \
    -E HEAD="${HEAD:-}" -E DARK="${DARK:-}" -E LOGS="${LOGS:-}" -E STAY="${STAY:-}" -E KEEP="${KEEP:-}" \
    -E TRACE="${TRACE:-}" -E SITE="${SITE:-site-build}" -E PLAIN="${PLAIN:-}" -E EVAL="${EVAL:-}" \
    /bin/sh -c "$inner" look "$@"
