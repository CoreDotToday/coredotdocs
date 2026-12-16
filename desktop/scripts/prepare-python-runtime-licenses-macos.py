"""Draft the notice inventory for native libraries in the macOS arm64 CPython runtime.

This is the macOS counterpart of prepare-python-runtime-licenses.py (Windows x64,
reviewed). It writes desktop/licenses/python-runtime-3.13.18-darwin-arm64.json with
`review.status` = "draft". Packaging stops on a draft: the owner reads
desktop/licenses/REVIEW-darwin-arm64.md, checks the inventory and sets the status to
"reviewed". This script never writes "reviewed"; regenerating keeps a review only when
nothing in the inventory changed.

Run with the uv-managed Python 3.13.18 (standalone build 20261026) on an Apple Silicon
Mac, from the backend build venv (it reads the installed uvloop). Downloads are
checksum-pinned metadata and notice texts; no downloaded code runs or is extracted.
Use --check for an offline check of the committed inventory against this runtime.

How the component list is derived (all at the build's pinned commit):
  - cpython-unix/targets.yml, `aarch64-apple-darwin.needs`: what the build compiles in.
    autoconf, m4 and pkgconf are build tools and are not linked.
  - pythonbuild/downloads.json: each component's version, source archive and notice file.
  - Components shared with the Windows runtime (same version, same notice) are taken
    verbatim from the reviewed Windows inventory, so the two cannot drift apart.
  - zlib, libedit and ncurses are NOT listed: on macOS the runtime links the operating
    system's own copies (/usr/lib/libz.1.dylib …), which are not distributed with the app.
  - Tcl/Tk is NOT listed: the runtime ships it as separate libraries (libtcl9.0.dylib,
    _tkinter) that the desktop bundle must not contain; collect-python-licenses.py stops
    the build if it does.
  - libuv is listed although it is not part of the runtime: uvloop, installed only off
    Windows, links it statically and its wheel carries no libuv notice.
"""
from __future__ import annotations

import argparse
import decimal
import hashlib
import importlib.metadata
import json
from pathlib import Path
import platform
import pyexpat
import sqlite3
import ssl
import subprocess
import sys
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
CACHE = ROOT / "desktop/dist/license-cache"
VERSION = "3.13.18"
BUILD = "20261026"
PLATFORM = "darwin-arm64"
OUT = ROOT / f"desktop/licenses/python-runtime-{VERSION}-{PLATFORM}.json"
WINDOWS = ROOT / f"desktop/licenses/python-runtime-{VERSION}.json"
COMMIT = "fa506e0858ac9f2cc5b289c137b888a2aa24d1ee"
BASE = f"https://raw.githubusercontent.com/astral-sh/python-build-standalone/{COMMIT}/"
METADATA_SHA = "8b0e472c66797dcd58dfa461171c7f416602503924091e5e4629e776221b8a27"  # pythonbuild/downloads.json (same pin as Windows)
TARGETS_SHA = "c66d7b7cf06663d5a2c952904f7e204379c4ab328f7c4dcd663ce204966c192f"  # cpython-unix/targets.yml
TARGET = "aarch64-apple-darwin"
BUILD_TOOLS = {"autoconf", "m4", "pkgconf"}
NOT_BUNDLED = {"tcl", "tk"}  # separate runtime libraries the desktop bundle must not contain
EXPECTED_NEEDS = {"autoconf", "bzip2", "expat", "libffi", "m4", "mpdecimal", "openssl-3.5", "pkgconf", "sqlite", "tcl", "tk", "uuid", "xz", "zstd"}
# Versions of the libraries compiled into libpython. zlib is the operating system's and varies with macOS: not pinned.
NATIVE_VERSIONS = {"openssl": "3.5.9", "sqlite": "3.53.1", "expat": "2.9.0", "mpdecimal": "4.0.0"}
# downloads.json key -> package name in the reviewed Windows inventory (same version and notices there)
SHARED = {"bzip2": "bzip2", "expat": "Expat", "libffi": "libffi", "mpdecimal": "mpdecimal", "openssl-3.5": "OpenSSL", "sqlite": "SQLite", "xz": "liblzma"}
# Components the Windows runtime does not have: (name, version, license, notice file, sha256 of that notice at COMMIT)
MAC_ONLY = {
    "uuid": ("libuuid", "1.0.3", "BSD-3-Clause", "LICENSE.libuuid.txt", "122ee1f7e258f2c3c0e538a75c037684f420454bf3850ddc74ce750bbf5fe86b"),
    "zstd": ("Zstandard", "1.5.7", "BSD-3-Clause", "LICENSE.zstd.txt", "7055266497633c9025b777c78eb7235af13922117480ed5c674677adc381c9d8"),
}
# libuv as vendored by the installed uvloop release (its git submodule), with both notice files.
UVLOOP_VERSION = "0.23.0"
LIBUV_VERSION = "1.52.1"
LIBUV_COMMIT = "1cfa32ff59c076ffb6ed735bbc8c18361558661f"
LIBUV_BASE = f"https://raw.githubusercontent.com/libuv/libuv/{LIBUV_COMMIT}/"
LIBUV_NOTICES = {
    "LICENSE": "16de0c32b265cb7d46a6d3bd614f259dd4d693a5e26b3407b04aae8d73041f0c",
    "LICENSE-extra": "262c44bd2cdba037e6d2a82fba15f5800d292bc993a6f5d6b6ea487744d02836",
}
SYSTEM_LIBRARY_PREFIXES = ("/usr/lib/", "/System/Library/")


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def pinned_download(url: str, expected: str) -> bytes:
    CACHE.mkdir(parents=True, exist_ok=True)
    cached = CACHE / f"python-runtime-macos-{expected}.txt"
    if cached.exists() and sha(cached.read_bytes()) == expected:
        return cached.read_bytes()
    request = urllib.request.Request(url, headers={"User-Agent": "coredotdocs-license-inventory"})
    with urllib.request.urlopen(request, timeout=60) as response:
        data = response.read(2_000_001)
    if len(data) > 2_000_000:
        raise ValueError(f"Unexpectedly large upstream file: {url}")
    if sha(data) != expected:
        raise ValueError(f"Upstream checksum mismatch: {url}")
    cached.write_bytes(data)
    return data


def needs_of_target(targets_yml: str) -> set[str]:
    """The `needs:` list of TARGET, read without a YAML dependency (the file is a flat two-level mapping)."""
    lines = targets_yml.splitlines()
    try:
        start = lines.index(f"{TARGET}:")
    except ValueError as error:
        raise ValueError(f"Build manifest has no {TARGET} target") from error
    needs, inside = set(), False
    for line in lines[start + 1:]:
        if line and not line.startswith(" "):
            break
        if line.strip() == "needs:":
            inside = True
        elif inside and line.strip().startswith("- "):
            needs.add(line.strip()[2:].strip())
        elif inside and line.strip():
            inside = False
    return needs


def runtime_info() -> dict:
    if sys.platform != "darwin" or platform.machine().lower() != "arm64":
        raise ValueError("This inventory is macOS arm64 only; other platforms need their own")
    if platform.python_version() != VERSION:
        raise ValueError(f"Expected Python {VERSION}, got {platform.python_version()}")
    runtime = Path(sys.base_prefix)
    if (runtime / "BUILD").read_text(encoding="utf8").strip() != BUILD:
        raise ValueError(f"Expected python-build-standalone build {BUILD}")
    versions = {
        "openssl": ssl.OPENSSL_VERSION.split()[1],
        "sqlite": sqlite3.sqlite_version,
        "expat": pyexpat.EXPAT_VERSION.removeprefix("expat_"),
        "mpdecimal": decimal.__libmpdec_version__,
    }
    if versions != NATIVE_VERSIONS:
        raise ValueError(f"Native runtime versions need review: {versions}")
    library = runtime / "lib" / "libpython3.13.dylib"
    # Everything the inventory lists is compiled into this one library. What it loads from elsewhere must be the
    # operating system's: a third-party dynamic library here would be an unlisted component.
    # otool prints the file, then the library's own install name, then what it loads
    linked = subprocess.run(["otool", "-L", str(library)], check=True, capture_output=True, text=True).stdout.splitlines()[2:]
    foreign = [line.split()[0] for line in linked if line.strip() and not line.split()[0].startswith(SYSTEM_LIBRARY_PREFIXES)]
    if foreign:
        raise ValueError(f"Runtime library loads non-system libraries that need review: {foreign}")
    uvloop = importlib.metadata.version("uvloop")
    if uvloop != UVLOOP_VERSION:
        raise ValueError(f"uvloop {uvloop} is installed; the libuv notice is pinned for uvloop {UVLOOP_VERSION}")
    from uvloop import loop  # the running binary reports the libuv it was built with

    packed = loop.libuv_get_version()  # UV_VERSION_HEX: major << 16 | minor << 8 | patch
    linked_libuv = f"{packed >> 16}.{(packed >> 8) & 0xFF}.{packed & 0xFF}"
    if linked_libuv != LIBUV_VERSION:
        raise ValueError(f"uvloop links libuv {linked_libuv}, expected {LIBUV_VERSION}")
    return {"runtimeVersion": VERSION, "runtimeBuild": BUILD, "nativeVersions": versions,
            "runtimeBinarySha256": {PLATFORM: {"lib/libpython3.13.dylib": sha(library.read_bytes())}}}


def build_inventory() -> dict:
    runtime = runtime_info()
    downloads = json.loads(pinned_download(BASE + "pythonbuild/downloads.json", METADATA_SHA))
    needs = needs_of_target(pinned_download(BASE + "cpython-unix/targets.yml", TARGETS_SHA).decode("utf8"))
    if needs != EXPECTED_NEEDS:
        raise ValueError(f"Build components changed and need review: {sorted(needs ^ EXPECTED_NEEDS)}")
    linked = needs - BUILD_TOOLS - NOT_BUNDLED
    if linked != set(SHARED) | set(MAC_ONLY):
        raise ValueError(f"Unclassified runtime components: {sorted(linked ^ (set(SHARED) | set(MAC_ONLY)))}")
    reviewed = json.loads(WINDOWS.read_text(encoding="utf8"))
    by_name = {package["name"]: package for package in reviewed["packages"]}
    packages, texts = [], {}
    for key, name in SHARED.items():
        package = dict(by_name[name])
        source = downloads[key]
        if package["sourceSha256"] != source["sha256"] or package["sourceArchive"] != source["url"]:
            raise ValueError(f"Shared component differs from the reviewed Windows inventory: {name}")
        package["sharedWith"] = "win32-x64 (reviewed inventory, identical source archive and notices)"
        for digest in package["noticeTexts"].values():
            texts[digest] = reviewed["texts"][digest]
        packages.append(package)
    for key, (name, version, license_id, notice_file, notice_sha) in MAC_ONLY.items():
        source = downloads[key]
        if source["version"] != version or source["license_file"] != notice_file or source.get("licenses") != [license_id]:
            raise ValueError(f"Unexpected runtime build component: {key}")
        text = pinned_download(BASE + notice_file, notice_sha).decode("utf8")
        texts[notice_sha] = text
        package = {"name": name, "version": version, "license": license_id, "source": source.get("upstream_url", source["url"]),
                   "sourceArchive": source["url"], "sourceSha256": source["sha256"],
                   "noticeSource": BASE + notice_file, "noticeTexts": {notice_file: notice_sha}}
        if key == "zstd":
            package["scope"] = "Listed conservatively: the build compiles it for every supported Python, but CPython 3.13 has no zstd module."
        packages.append(package)
    libuv = {"name": "libuv", "version": LIBUV_VERSION, "license": "MIT", "source": "https://github.com/libuv/libuv",
             "sourceArchive": f"https://github.com/libuv/libuv/archive/{LIBUV_COMMIT}.tar.gz",
             "noticeSource": LIBUV_BASE, "noticeTexts": {},
             "scope": f"Statically linked into uvloop {UVLOOP_VERSION} (its vendor/libuv submodule at this commit). uvloop is installed only off Windows; its wheel carries uvloop's own notices but not libuv's."}
    for notice_file, notice_sha in LIBUV_NOTICES.items():
        texts[notice_sha] = pinned_download(LIBUV_BASE + notice_file, notice_sha).decode("utf8")
        libuv["noticeTexts"][f"libuv/{notice_file}"] = notice_sha
    packages.append(libuv)
    return {"schemaVersion": 1, "component": "CPython macOS arm64 native runtime libraries",
            "scope": "Native libraries compiled into the macOS arm64 CPython standalone runtime (libpython3.13.dylib), plus libuv as linked into uvloop. zlib, libedit and ncurses are the operating system's and are not distributed. Tcl/Tk is a separate runtime library that the desktop bundle must not contain. CPython's own notice is collected from the installed runtime.",
            **runtime, "buildSource": f"https://github.com/astral-sh/python-build-standalone/tree/{COMMIT}",
            "buildManifest": {"source": BASE + "pythonbuild/downloads.json", "sha256": METADATA_SHA},
            "targetManifest": {"source": BASE + "cpython-unix/targets.yml", "sha256": TARGETS_SHA, "target": TARGET,
                               "needs": sorted(needs), "buildTools": sorted(BUILD_TOOLS), "notBundled": sorted(NOT_BUNDLED)},
            "packages": sorted(packages, key=lambda p: p["name"].lower()), "texts": dict(sorted(texts.items()))}


def content_digest(inventory: dict) -> str:
    """What a review covers: everything but the review record itself."""
    return sha(json.dumps({k: v for k, v in inventory.items() if k != "review"}, ensure_ascii=False, sort_keys=True).encode("utf8"))


def verify_inventory(inventory: dict) -> None:
    if inventory.get("schemaVersion") != 1:
        raise ValueError("Unsupported runtime inventory schema")
    for key, expected in runtime_info().items():
        if inventory.get(key) != expected:
            raise ValueError(f"Runtime inventory mismatch: {key}")
    expected_names = set(SHARED.values()) | {entry[0] for entry in MAC_ONLY.values()} | {"libuv"}
    if {package.get("name") for package in inventory.get("packages", [])} != expected_names:
        raise ValueError("Runtime notice components changed")
    referenced = {digest for package in inventory["packages"] for digest in package["noticeTexts"].values()}
    if set(inventory.get("texts", {})) != referenced:
        raise ValueError("Runtime notice texts and references differ")
    for digest, text in inventory["texts"].items():
        if not text.strip() or sha(text.encode("utf8")) != digest:
            raise ValueError("Runtime notice text is corrupt")
    review = inventory.get("review") or {}
    if review.get("status") not in {"draft", "reviewed"}:
        raise ValueError("Inventory has no review record")
    if review["status"] == "reviewed" and review.get("contentSha256") != content_digest(inventory):
        raise ValueError("Inventory changed after it was reviewed; review it again")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--check", action="store_true", help="Verify the committed inventory and this runtime offline")
    args = parser.parse_args()
    if args.check:
        inventory = json.loads(OUT.read_text(encoding="utf8"))
        verify_inventory(inventory)
    else:
        inventory = build_inventory()
        previous = json.loads(OUT.read_text(encoding="utf8")) if OUT.exists() else {}
        kept = previous.get("review") or {}
        if kept.get("status") == "reviewed" and kept.get("contentSha256") == content_digest(inventory):
            inventory["review"] = kept  # nothing changed since the owner reviewed it
        else:
            inventory["review"] = {"status": "draft", "contentSha256": content_digest(inventory),
                                   "checklist": "desktop/licenses/REVIEW-darwin-arm64.md",
                                   "note": "Prepared by tooling. Packaging stops until the owner reviews it and sets status to \"reviewed\" with reviewedBy and reviewedOn."}
        verify_inventory(inventory)
        OUT.write_text(json.dumps(inventory, ensure_ascii=False, indent=2) + "\n", encoding="utf8")
    print(f"Verified Python {VERSION} build {BUILD} for {PLATFORM}: {len(inventory['packages'])} native components, "
          f"review status {inventory['review']['status']} -> {OUT}")


if __name__ == "__main__":
    main()
