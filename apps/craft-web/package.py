#!/usr/bin/env python3
"""Package ArtCraft's Craft apps (their upstream web builds) for RAST's App Center.

    python3 -I apps/craft-web/package.py build <package> <out dir> [--smoke <scripts dir>]
    python3 -I apps/craft-web/package.py smoke <package> <scripts dir> [<version>]
    python3 -I apps/craft-web/package.py upstream
    python3 -I apps/craft-web/package.py update <scripts dir> <report.json>
    python3 -I apps/craft-web/package.py tell <report.json> <run url>
    python3 -I apps/craft-web/package.py check
    python3 -I apps/craft-web/package.py catalog-entries <minRastVersion>

`build` downloads `<repo>-web-<version>.zip` from the upstream release
`v<version>` (crafts.json), and accepts it only when:

- SHA256SUMS.txt is signed by ArtCraft's release key (pinned here by file
  and fingerprint), checked with gpgv;
- the zip's SHA-256 is the one SHA256SUMS.txt lists, and the one GitHub
  reports for the release asset.

The unmodified web build becomes `<package>/web/` (RAST shows its
index.html as a web page window, sandboxed in an origin of its own), next to
NOTICE-RAST.md saying where it came from. One reproducible archive per
target (the same files: a web page runs anywhere), and SHA256SUMS.

`smoke` runs a build as RAST shows it (smoke.mjs, with RAST's page scripts
web_bridge.js and web_storage.js in <scripts dir>): it must start, and take
RAST documents (`files`) and commands (`commands`) as crafts.json says.
`build --smoke` packages only a build that passes.

`upstream` lists the apps whose upstream has a newer stable release with a
web build; `update` tries each (verified as `build` does, then its smoke
test), sets the ones that pass in crafts.json, and writes what it released
and what it held (and why) to <report.json> (the craft-upstream workflow);
`tell` writes the run's summary and keeps one issue per held version.

`check` validates crafts.json, the pinned key and the icons. Needs: gh
(authenticated), gpg and gpgv; node 22 and Chrome for the smoke test.
"""

import gzip
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parent.parent
TARGETS = ("linux-x86_64", "linux-aarch64")
# Upper bound for one unpacked web build (the largest is about 200 MB).
MAX_UNPACKED = 1024 * 1024 * 1024
PACKAGE_ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")
VERSION = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+$")


def fail(message: str) -> None:
    print(f"craft-web: {message}", file=sys.stderr)
    sys.exit(1)


def load() -> dict:
    return json.loads((HERE / "crafts.json").read_text())


def find(config: dict, package: str) -> dict:
    for app in config["apps"]:
        if app["package"] == package:
            return app
    fail(f"{package} is not in crafts.json")
    raise AssertionError


def run(args: list[str], **kwargs) -> subprocess.CompletedProcess:
    return subprocess.run(args, check=True, **kwargs)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def key_fingerprint(key_file: Path) -> str:
    shown = run(
        ["gpg", "--show-keys", "--with-colons", "--with-fingerprint", str(key_file)],
        capture_output=True,
        text=True,
    ).stdout
    for line in shown.splitlines():
        if line.startswith("fpr:"):
            return line.split(":")[9]
    fail(f"{key_file.name} holds no key")
    raise AssertionError


def check(config: dict) -> None:
    upstream = config["upstream"]
    key_file = HERE / upstream["signingKey"]
    if key_fingerprint(key_file) != upstream["signingKeyFingerprint"]:
        fail(f"{key_file.name} is not the key {upstream['signingKeyFingerprint']}")
    seen = set()
    for app in config["apps"]:
        package = app["package"]
        if not PACKAGE_ID.match(package) or package in seen:
            fail(f"bad or repeated package id {package!r}")
        seen.add(package)
        if not VERSION.match(app["version"]):
            fail(f"{package}: version {app['version']!r} is not x.y.z")
        if not re.match(r"^[A-Za-z0-9_.-]+$", app["repo"]):
            fail(f"{package}: bad repo {app['repo']!r}")
        icon = REPO_ROOT / "icons" / f"{package}.png"
        data = icon.read_bytes() if icon.is_file() else b""
        if not data.startswith(b"\x89PNG\r\n\x1a\n") or len(data) > 64 * 1024:
            fail(f"{package}: icons/{package}.png must be a PNG of at most 64 KiB")
        size = app["defaultSize"]
        if not (200 <= size["w"] <= 4000 and 150 <= size["h"] <= 3000):
            fail(f"{package}: defaultSize out of range")
        for key in ("files", "commands"):
            if app.get(key, True) is not True:
                fail(f"{package}: {key} is true or absent")
        opens = app.get("opens", [])
        if opens and not app.get("files"):
            fail(f"{package}: opens needs files (the app takes documents from RAST)")
        for ext in opens:
            if not re.match(r"^\.[a-z0-9]{1,15}$", ext):
                fail(f"{package}: opens entry {ext!r} is not a lowercase .extension")
    print(f"crafts.json: {len(seen)} apps, key {upstream['signingKeyFingerprint']}")


def unpack(archive: Path, prefix: str, dest: Path) -> None:
    """Extract the zip's `prefix/` folder into dest, refusing anything odd."""
    total = 0
    with zipfile.ZipFile(archive) as bundle:
        for info in bundle.infolist():
            name = info.filename
            if not name.startswith(prefix + "/"):
                fail(f"{archive.name}: {name} is outside {prefix}/")
            relative = name[len(prefix) + 1 :]
            if not relative:
                continue
            parts = relative.rstrip("/").split("/")
            if any(part in ("", ".", "..") for part in parts) or "\\" in relative:
                fail(f"{archive.name}: unsafe path {name}")
            mode = (info.external_attr >> 16) & 0o170000
            if mode not in (0, 0o100000, 0o040000):
                fail(f"{archive.name}: {name} is not a plain file or folder")
            target = dest.joinpath(*parts)
            if info.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            total += info.file_size
            if total > MAX_UNPACKED:
                fail(f"{archive.name}: unpacks to more than {MAX_UNPACKED} bytes")
            target.parent.mkdir(parents=True, exist_ok=True)
            with bundle.open(info) as source, target.open("wb") as out:
                shutil.copyfileobj(source, out)
            target.chmod(0o644)


def tar_gz(source: Path, top: str, out: Path) -> None:
    """A reproducible .tar.gz of source as `top/` (sorted, root-owned, fixed times)."""
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w", format=tarfile.PAX_FORMAT) as archive:
        paths = sorted(source.rglob("*"), key=lambda p: p.relative_to(source).as_posix())
        for path in [source, *paths]:
            relative = path.relative_to(source).as_posix()
            arcname = top if relative == "." else f"{top}/{relative}"
            info = tarfile.TarInfo(arcname)
            info.uid = info.gid = 0
            info.uname = info.gname = ""
            info.mtime = 946684800
            if path.is_dir():
                info.type = tarfile.DIRTYPE
                info.mode = 0o755
                archive.addfile(info)
            else:
                info.mode = 0o644
                info.size = path.stat().st_size
                with path.open("rb") as handle:
                    archive.addfile(info, handle)
    with out.open("wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", mtime=0, filename="") as packed:
        packed.write(buffer.getvalue())


def fetch(config: dict, app: dict, work: Path) -> tuple[Path, str]:
    """Download the app's upstream web build (its `version`) into `work` and
    verify it; returns the staged package folder (its build in `web/`) and
    the zip's SHA-256."""
    upstream = config["upstream"]
    package, version, repo = app["package"], app["version"], app["repo"]
    owner = upstream["owner"]
    tag = f"v{version}"
    asset = f"{repo}-web-{version}.zip"
    downloads = work / "downloads"
    downloads.mkdir()
    for name in (asset, "SHA256SUMS.txt", "SHA256SUMS.txt.asc"):
        run(["gh", "release", "download", tag, "-R", f"{owner}/{repo}", "-p", name, "-D", str(downloads)])
    # The pinned key signs the checksums.
    keyring = work / "artcraft.gpg"
    with (HERE / upstream["signingKey"]).open("rb") as armored, keyring.open("wb") as out:
        run(["gpg", "--dearmor"], stdin=armored, stdout=out)
    run(["gpgv", "--keyring", str(keyring), str(downloads / "SHA256SUMS.txt.asc"), str(downloads / "SHA256SUMS.txt")])
    listed = {}
    for line in (downloads / "SHA256SUMS.txt").read_text().splitlines():
        match = re.match(r"^([0-9a-f]{64})\s+\*?(\S+)$", line.strip())
        if match:
            listed[match.group(2)] = match.group(1)
    digest = sha256(downloads / asset)
    if listed.get(asset) != digest:
        fail(f"{asset}: SHA-256 {digest} is not the one in the signed SHA256SUMS.txt")
    release = json.loads(
        run(["gh", "api", f"repos/{owner}/{repo}/releases/tags/{tag}"], capture_output=True, text=True).stdout
    )
    github = next((a.get("digest") for a in release["assets"] if a["name"] == asset), None)
    if github != f"sha256:{digest}":
        fail(f"{asset}: GitHub reports {github}, the file is sha256:{digest}")
    if release.get("prerelease") or release.get("draft"):
        fail(f"{owner}/{repo} {tag} is not a published stable release")

    stage = work / "stage" / package
    web = stage / "web"
    web.mkdir(parents=True)
    unpack(downloads / asset, f"{repo}-web-{version}", web)
    if not (web / "index.html").is_file() or not any(web.rglob("*_bg.wasm")):
        fail(f"{asset}: no index.html and WebAssembly")
    shutil.rmtree(downloads)
    return stage, digest


def smoke(app: dict, web: Path, scripts: Path, shot: Path | None = None) -> dict:
    """Run the app's web build as RAST shows it (smoke.mjs): it must start,
    and take RAST documents and commands as crafts.json says."""
    args = ["node", str(HERE / "smoke.mjs"), str(web), str(scripts)]
    if app.get("files"):
        args.append("--files")
    if app.get("commands"):
        args.append("--commands")
    if shot:
        args += ["--shot", str(shot)]
    try:
        done = subprocess.run(args, capture_output=True, text=True, timeout=600)
        log = done.stdout + done.stderr
    except subprocess.TimeoutExpired as error:
        log = f"{error.stdout or ''}{error.stderr or ''}\nsmoke test ran out of time"
    result = {"ok": False, "problems": ["the smoke test reported nothing"]}
    for line in log.splitlines():
        if line.startswith("SMOKE "):
            result = json.loads(line[len("SMOKE ") :])
    result["log"] = log[-6000:]
    return result


def broke(result: dict) -> bool:
    """Whether the smoke test itself failed (Chrome, the harness), not the app."""
    return any(str(p).startswith("smoke test broke") for p in result.get("problems") or []) or not result.get(
        "problems"
    )


def build(config: dict, package: str, out_dir: Path, scripts: Path | None = None) -> None:
    check(config)
    app = find(config, package)
    upstream = config["upstream"]
    version, repo = app["version"], app["repo"]
    owner = upstream["owner"]
    tag = f"v{version}"
    asset = f"{repo}-web-{version}.zip"
    out_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=f"craft-{package}-") as scratch:
        stage, digest = fetch(config, app, Path(scratch))
        if scripts is not None:
            result = smoke(app, stage / "web", scripts)
            if not result["ok"] and broke(result):
                print(result["log"])
                result = smoke(app, stage / "web", scripts)
            print(result["log"])
            if not result["ok"]:
                fail(f"{package} {version} failed its smoke test: {'; '.join(result['problems'])}")
        (stage / "NOTICE-RAST.md").write_text(
            f"# {app['name']} {version} for RAST\n\n"
            f"`web/` is the unmodified web build of {app['name']} {version} by ArtCraft\n"
            f"(https://github.com/{owner}/{repo}, {upstream['license']}; its own LICENSE and NOTICE\n"
            f"files are inside `web/`): `{asset}` from\n"
            f"https://github.com/{owner}/{repo}/releases/tag/{tag}, SHA-256 `{digest}`,\n"
            f"listed in SHA256SUMS.txt signed by ArtCraft's release key\n"
            f"{upstream['signingKeyFingerprint']}.\n\n"
            f"Packaged for RAST's App Center by https://github.com/Enricko/rast-packages\n"
            f"(apps/craft-web). RAST shows `web/index.html` in a sandboxed window of its own\n"
            f"origin: it reaches nothing of RAST and keeps no storage between visits.\n"
        )
        sums = []
        for target in TARGETS:
            name = f"{package}-{version}-{target}.tar.gz"
            tar_gz(stage, package, out_dir / name)
            sums.append(f"{sha256(out_dir / name)}  {name}")
        (out_dir / "SHA256SUMS").write_text("\n".join(sums) + "\n")
    print("\n".join(sums))


# --------------------------------------------------------------- upstream


def newer_version(app: dict, release: dict) -> str | None:
    """The version of upstream's latest release (`release`, GitHub's JSON)
    when it is a newer stable one with a web build and signed checksums."""
    if release.get("draft") or release.get("prerelease"):
        return None
    tag = str(release.get("tag_name", ""))
    version = tag[1:] if tag.startswith("v") else ""
    if not VERSION.match(version) or version_key(version) <= version_key(app["version"]):
        return None
    names = {asset.get("name") for asset in release.get("assets", [])}
    if not {f"{app['repo']}-web-{version}.zip", "SHA256SUMS.txt", "SHA256SUMS.txt.asc"} <= names:
        return None
    return version


def upstream_releases(config: dict) -> list[dict]:
    """The apps whose upstream has a newer stable release."""
    owner = config["upstream"]["owner"]
    newer = []
    for app in config["apps"]:
        try:
            answer = run(
                ["gh", "api", f"repos/{owner}/{app['repo']}/releases/latest"], capture_output=True, text=True
            ).stdout
        except subprocess.CalledProcessError as error:
            print(f"craft-web: {owner}/{app['repo']}: no latest release ({error.stderr.strip()})", file=sys.stderr)
            continue
        version = newer_version(app, json.loads(answer))
        if version:
            newer.append({"package": app["package"], "name": app["name"], "from": app["version"], "to": version})
    return newer


def with_versions(text: str, versions: dict[str, str]) -> str:
    """crafts.json (its text) with these packages at these versions, in its
    own layout."""
    config = json.loads(text)
    if json.dumps(config, indent=2, ensure_ascii=False) + "\n" != text:
        fail("crafts.json is not in its usual layout (2-space JSON)")
    for app in config["apps"]:
        if app["package"] in versions:
            app["version"] = versions[app["package"]]
    return json.dumps(config, indent=2, ensure_ascii=False) + "\n"


def update(config: dict, scripts: Path, report: Path) -> None:
    """Try each newer upstream release: download and verify it, run its smoke
    test, and set the versions that pass in crafts.json. `report` gets
    {released: [...], held: [...]} for the workflow."""
    released, held = [], []
    for item in upstream_releases(config):
        app = {**find(config, item["package"]), "version": item["to"]}
        print(f"== {item['name']} {item['from']} -> {item['to']}", flush=True)
        with tempfile.TemporaryDirectory(prefix=f"craft-{app['package']}-") as scratch:
            try:
                stage, _ = fetch(config, app, Path(scratch))
            except (SystemExit, subprocess.CalledProcessError) as error:
                held.append({**item, "reason": f"its download or signature check failed ({error})", "log": ""})
                continue
            result = smoke(app, stage / "web", scripts)
            if not result["ok"] and broke(result):
                # The test itself failed (Chrome), not the app: once more.
                print(result["log"], flush=True)
                result = smoke(app, stage / "web", scripts)
        print(result["log"], flush=True)
        if result["ok"]:
            released.append(item)
        else:
            held.append({**item, "reason": "; ".join(result.get("problems") or ["it failed"]), "log": result["log"]})
    if released:
        path = HERE / "crafts.json"
        path.write_text(with_versions(path.read_text(), {r["package"]: r["to"] for r in released}))
    report.write_text(json.dumps({"released": released, "held": held}, indent=2) + "\n")
    for item in released:
        print(f"release: {item['name']} {item['from']} -> {item['to']}")
    for item in held:
        print(f"held: {item['name']} {item['to']}: {item['reason']}")


def what_it_does(app: dict) -> str:
    """How the app works in RAST, as its description says it."""
    if app.get("files") and app.get("commands"):
        return "it opens and saves files in your RAST files, and AI Agent can work in it"
    if app.get("files"):
        return "it opens and saves files in your RAST files"
    if app.get("commands"):
        return "open files from your device and save them as downloads; AI Agent can work in it"
    return "open files from your device and save them as downloads"


# The RAST release whose web page windows carry the bridge: an app with
# `files` or `commands` (and `opens`) needs it.
BRIDGE_RAST = "0.9.20"


def version_key(version: str) -> tuple:
    return tuple(int(part) for part in version.split("."))


def min_rast_for(app: dict, min_rast: str) -> str:
    if (app.get("files") or app.get("commands")) and version_key(min_rast) < version_key(BRIDGE_RAST):
        return BRIDGE_RAST
    return min_rast


def catalog_entries(config: dict, min_rast: str) -> None:
    upstream = config["upstream"]
    entries = {}
    for app in config["apps"]:
        package = app["package"]
        window = {"entry": "web/index.html", "sdk": 1, "singleton": True, "defaultSize": app["defaultSize"]}
        if app.get("opens"):
            window["opens"] = app["opens"]
        entries[package] = {
            "name": app["name"],
            "description": (
                f"{app['summary']} ArtCraft's {app['name']} (open source, {upstream['license']}), "
                f"its web version in a sandboxed window: {what_it_does(app)}. "
                f"Packaged from upstream's signed release by this repository's craft-web workflow."
            ),
            "homepage": app["homepage"],
            "license": upstream["license"],
            "icon": f"icons/{package}.png",
            "keepPatches": 1,
            "githubAttestations": True,
            "releaseRepos": ["Enricko/rast-packages"],
            "minRastVersion": min_rast_for(app, min_rast),
            "app": {"id": package, "window": window},
            "channels": [{"id": "stable", "label": app["name"], "status": "stable"}],
        }
    print(json.dumps(entries, indent=2))


HELD = " held from App Center"


def held_title(name: str, version: str) -> str:
    return f"{name} {version}{HELD}"


def summary(report: dict) -> str:
    """The run's summary (Markdown)."""
    lines = ["## Craft apps from upstream", ""]
    if not report["released"] and not report["held"]:
        lines.append("Every app is at upstream's latest stable release.")
    for item in report["released"]:
        lines.append(f"- **{item['name']} {item['to']}** (was {item['from']}): passed, released")
    for item in report["held"]:
        lines.append(f"- **{item['name']} {item['to']}**: held, App Center keeps {item['from']}: {item['reason']}")
    return "\n".join(lines) + "\n"


def tell(config: dict, report_path: Path, run_url: str) -> None:
    """The run's summary, an issue for each version held (one per version,
    even once closed), and the held issues of each released app closed."""
    report = json.loads(report_path.read_text())
    out = os.environ.get("GITHUB_STEP_SUMMARY")
    if out:
        with open(out, "a") as handle:
            handle.write(summary(report))
    print(summary(report))
    if not report["released"] and not report["held"]:
        return
    owner = config["upstream"]["owner"]
    issues = json.loads(
        run(
            ["gh", "issue", "list", "--state", "all", "--limit", "500", "--json", "number,title,state"],
            capture_output=True,
            text=True,
        ).stdout
    )
    for item in report["held"]:
        title = held_title(item["name"], item["to"])
        if any(issue["title"] == title for issue in issues):
            continue
        repo = find(config, item["package"])["repo"]
        log = item.get("log", "")[-3000:].replace("```", "~~~")
        body = (
            f"The craft-upstream workflow held {item['name']} {item['to']} "
            f"(https://github.com/{owner}/{repo}/releases/tag/v{item['to']}) out of App Center: "
            f"{item['reason']}.\n\nApp Center keeps offering {item['from']}. The workflow tries "
            f"again every hour, and closes this issue once a version of {item['name']} passes.\n\n"
            f"Run: {run_url}\n\n<details><summary>Smoke test</summary>\n\n```\n{log}\n```\n</details>\n"
        )
        run(["gh", "issue", "create", "--title", title, "--body", body])
    for item in report["released"]:
        for issue in issues:
            title = issue["title"]
            if issue["state"] == "OPEN" and title.startswith(item["name"] + " ") and title.endswith(HELD):
                comment = f"{item['name']} {item['to']} passed its smoke test and is released: {run_url}"
                run(["gh", "issue", "close", str(issue["number"]), "--comment", comment])


def main() -> None:
    argv = sys.argv[1:]
    if argv[:1] == ["check"]:
        check(load())
    elif len(argv) in (3, 5) and argv[0] == "build" and (len(argv) == 3 or argv[3] == "--smoke"):
        build(load(), argv[1], Path(argv[2]).resolve(), Path(argv[4]).resolve() if len(argv) == 5 else None)
    elif len(argv) in (3, 4) and argv[0] == "smoke":
        config = load()
        check(config)
        app = find(config, argv[1])
        if len(argv) == 4:
            app = {**app, "version": argv[3]}
        with tempfile.TemporaryDirectory(prefix=f"craft-{app['package']}-") as scratch:
            stage, _ = fetch(config, app, Path(scratch))
            result = smoke(app, stage / "web", Path(argv[2]).resolve())
        print(result["log"])
        sys.exit(0 if result["ok"] else 1)
    elif argv == ["upstream"]:
        print(json.dumps(upstream_releases(load()), indent=2))
    elif len(argv) == 3 and argv[0] == "update":
        config = load()
        check(config)
        update(config, Path(argv[1]).resolve(), Path(argv[2]).resolve())
    elif len(argv) == 3 and argv[0] == "tell":
        tell(load(), Path(argv[1]).resolve(), argv[2])
    elif len(argv) == 2 and argv[0] == "catalog-entries":
        catalog_entries(load(), argv[1])
    else:
        print(__doc__, file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    os.umask(0o022)
    main()
