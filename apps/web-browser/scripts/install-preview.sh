#!/usr/bin/env bash
# install-preview.sh <archive> <version> <commit> [data dir] [owner]
#
# Installs a hand-built preview of RAST Browser as an official App Center
# package (unpacked, install marker, `current` link, database rows), the way
# App Center would, before the package has a catalog entry. Development only.
#
#   <archive>  what scripts/package.sh wrote (web-browser-0.1.0-linux-x86_64.tar.gz)
#   <version>  0.1.0-preview.<n>, one higher than the installed preview
#   <commit>   the rast-packages commit it was built from (pushed)
#   data dir   RAST's data folder (default /var/lib/rast)
#   owner      RAST's user (default rast)
#
# Run as root after `rast backup --scope db,config`, then `systemctl restart
# rast`. The manifest comes from preview-manifest.json beside this script;
# it and the renamed archive are kept in $RAST_PREVIEW_DIR (default
# ~/.cache/rast-tmp/web-browser-preview of the user who ran sudo). A later
# official release sorts after every preview and is offered as an update.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
src_archive=${1:?archive}
V=${2:?version}
SRC=${3:?source commit}
data=${4:-/var/lib/rast}
owner=${5:-rast}
id=web-browser
[[ $(id -u) == 0 ]] || { echo "run as root" >&2; exit 1; }
[[ $V =~ ^0\.1\.0-preview\.[0-9]+$ ]] || { echo "version must be 0.1.0-preview.<n>" >&2; exit 1; }
[[ $SRC =~ ^[0-9a-f]{7,40}$ ]] || { echo "commit must be a hex commit id" >&2; exit 1; }

work=${RAST_PREVIEW_DIR:-$(getent passwd "${SUDO_USER:-root}" | cut -d: -f6)/.cache/rast-tmp/web-browser-preview}
mkdir -p "$work"
archive=$work/$id-$V-linux-x86_64.tar.gz
cp "$src_archive" "$archive"
sha=$(sha256sum "$archive" | awk '{print $1}')
size=$(stat -c %s "$archive")
url="https://github.com/Enricko/rast-packages/tree/$SRC/apps/web-browser"
manifest=$work/manifest-$V.json
python3 -I - "$here/preview-manifest.json" "$manifest" "$V" "$sha" "$size" "$url" "$SRC" "$here/../../../icons/web-browser.svg" <<'PY'
import base64, datetime, json, sys
template, out, v, sha, size, url, commit, icon = sys.argv[1:]
m = json.load(open(template))
assert m["id"] == "web-browser"
m["version"] = v
m["releaseDate"] = datetime.date.today().isoformat()
m["icon"] = {"mediaType": "image/svg+xml", "data": base64.b64encode(open(icon, "rb").read()).decode()}
a = m["artifacts"][0]
a.update(url=url, sha256=sha, size=int(size))
a["provenance"]["source"] = url
a["provenance"]["verification"] = f"Preview built from rast-packages {commit} on the server and installed by hand for testing; the release replaces it"
json.dump(m, open(out, "w"), indent=2, ensure_ascii=False)
PY

db=$data/rast.db
root=$data/packages/runtimes/$id
dir=$root/$V
sql() { sudo -u "$owner" sqlite3 -cmd ".timeout 10000" "$db" "$@"; }

# Only previews: refuse to touch a web-browser installed some other way.
have=$(sql "SELECT group_concat(version) FROM package_versions WHERE package_id='$id' AND version NOT LIKE '0.1.0-preview.%'")
if [[ -n "$have" ]]; then echo "$id $have is already installed; stopping" >&2; exit 1; fi

# The package folder is RAST's user's: everything in it is done as that
# user, so a link put there never leads root's writes elsewhere. Root only
# reads the archive (it may sit where that user cannot read).
as_owner() { sudo -u "$owner" sh -c 'umask 022; exec "$@"' as-owner "$@"; }
as_owner mkdir -p "$root"
as_owner rm -rf "$dir.new"
as_owner mkdir "$dir.new"
as_owner tar -xzf - -C "$dir.new" --strip-components=1 --no-same-owner <"$archive"
now=$(date +%s%3N)
files=$(tar -tzf "$archive" | grep -vc "/$")
as_owner python3 -I - "$dir.new/.rast-install.json" "$V" "$sha" "$size" "$url" "$now" "$files" <<'PY'
import json, os, sys
path, v, sha, size, url, now, files = sys.argv[1:]
fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o640)
with os.fdopen(fd, "w") as out:
    json.dump({"archives": [{"format": "tar.gz", "name": None, "sha256": sha, "size": int(size), "url": url}],
               "files": int(files), "id": "web-browser", "installedAt": int(now), "revision": 1, "sha256": sha,
               "target": "linux-x86_64", "url": url, "version": v}, out, indent=2, sort_keys=True)
PY
as_owner rm -rf "$dir"
as_owner mv "$dir.new" "$dir"
as_owner ln -sfn "$V" "$root/current"

by=$(sql "SELECT username FROM users WHERE role = 'admin' ORDER BY id LIMIT 1" | sed "s/'/''/g")
q=$(python3 -I -c 'import json,sys; print(json.dumps(json.load(open(sys.argv[1]))))' "$manifest" | sed "s/'/''/g")
sql <<SQL
BEGIN;
INSERT INTO packages (id, type, name, source, source_repo, publisher_id, publisher_name, default_version, created_at, updated_at)
  VALUES ('$id', 'app', 'RAST Browser', 'official', NULL, 'rast', 'RAST', NULL, $now, $now)
  ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at;
INSERT INTO package_versions (package_id, version, revision, target, manifest_json, artifact_url, artifact_sha256, release_tag, install_path, size_bytes, check_output, installed_by, installed_at)
  VALUES ('$id', '$V', 1, 'linux-x86_64', '$q', '$url', '$sha', NULL, '$dir', $size, 'preview installed by hand', '$by', $now)
  ON CONFLICT(package_id, version) DO UPDATE SET manifest_json = excluded.manifest_json, artifact_sha256 = excluded.artifact_sha256,
    install_path = excluded.install_path, size_bytes = excluded.size_bytes, installed_at = excluded.installed_at;
UPDATE packages SET default_version = '$V', updated_at = $now WHERE id = '$id';
COMMIT;
SQL
echo "installed $id $V at $dir ($sha); now: systemctl restart rast"
