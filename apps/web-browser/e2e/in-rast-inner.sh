#!/bin/bash
# Inside the unit of in-rast.sh: set a RAST up in /tmp, put the package in
# it, and run the test.
set -euo pipefail
export XDG_RUNTIME_DIR=/tmp/run
mkdir -p /tmp/run /tmp/data /tmp/storage && chmod 700 /tmp/run
port() { python3 -I -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])'; }
RAST_PORT=$(port) APPS_PORT=$(port)
export RAST_PORT APPS_PORT
cat > /tmp/rast.toml <<TOML
bind = "127.0.0.1:$RAST_PORT"
apps_bind = "127.0.0.1:$APPS_PORT"
data_dir = "/tmp/data"
storage_dir = "/tmp/storage"
app_servers_same_user = true
TOML
PASSWORD="Test-$(head -c 12 /dev/urandom | base64 | tr -d '/+=')-a1!"
export PASSWORD
printf '%s\n' "$PASSWORD" | "$RAST" --config /tmp/rast.toml user create-admin boss --password-stdin >/tmp/setup.log 2>&1 || { cat /tmp/setup.log; exit 1; }
python3 -I - <<'PY'
import base64, hashlib, json, os, sqlite3, tarfile, time
manifest = json.load(open("/bt/scripts/preview-manifest.json"))
version = manifest["version"] = "0.1.0-preview.1"
root = f"/tmp/data/packages/runtimes/web-browser/{version}"
os.makedirs(root)
with tarfile.open("/bt-package.tar.gz") as archive:
    for member in archive.getmembers():
        member.name = member.name.split("/", 1)[1] if "/" in member.name else "."
        archive.extract(member, root, filter="data")
now = int(time.time() * 1000)
db = sqlite3.connect("/tmp/data/rast.db", timeout=10)
db.execute("INSERT INTO packages (id, type, name, source, source_repo, publisher_id, publisher_name, default_version, created_at, updated_at) VALUES ('web-browser','app','RAST Browser','official',NULL,'rast','RAST',?,?,?)", (version, now, now))
artifact = manifest["artifacts"][0]
archive = open("/bt-package.tar.gz", "rb").read()
artifact.update(sha256=hashlib.sha256(archive).hexdigest(), size=len(archive))
manifest["releaseDate"] = "2026-12-24"
manifest["icon"] = {"mediaType": "image/svg+xml", "data": base64.b64encode(open("/bt-icon.svg", "rb").read()).decode()}
db.execute("INSERT INTO package_versions (package_id, version, revision, target, manifest_json, artifact_url, artifact_sha256, release_tag, install_path, size_bytes, check_output, installed_by, installed_at) VALUES ('web-browser',?,1,'linux-x86_64',?,?,?,NULL,?,1,'','boss',?)", (version, json.dumps(manifest), artifact["url"], artifact["sha256"], root, now))
db.commit()
PY
"$RAST" --config /tmp/rast.toml serve >/tmp/rast.log 2>&1 &
trap 'kill %1 2>/dev/null || true; [[ -z "${LOGS:-}" ]] || tail -n 40 /tmp/rast.log | cut -c1-300' EXIT
for _ in $(seq 100); do
    curl -fsS -o /dev/null "http://127.0.0.1:$RAST_PORT/api/health" 2>/dev/null && break
    sleep 0.1
done
if [[ -n "${HEAD:-}" ]]; then
    mkdir -p /tmp/.X11-unix
    __EGL_VENDOR_LIBRARY_DIRS=/nonexistent Xvfb ":$SCREEN" -screen 0 1400x900x24 -nolisten tcp >/dev/null 2>&1 &
    pulseaudio -n --daemonize=no --exit-idle-time=-1 --use-pid-file=no -L "module-native-protocol-unix socket=/tmp/pulse.sock auth-anonymous=1" -L "module-null-sink sink_name=out" >/dev/null 2>&1 &
    sleep 1.5
    export DISPLAY=":$SCREEN" PULSE_SERVER=unix:/tmp/pulse.sock LIBGL_ALWAYS_SOFTWARE=1 NO_AT_BRIDGE=1 DBUS_SESSION_BUS_ADDRESS=disabled:
fi
/usr/bin/node /bt/e2e/in-rast.mjs
