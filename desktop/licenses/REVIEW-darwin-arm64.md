# macOS (Apple Silicon) runtime notices — review checklist

`python-runtime-3.13.18-darwin-arm64.json` was prepared on 2026-12-16 by tooling
(`desktop/scripts/prepare-python-runtime-licenses-macos.py`, written with an AI assistant at the
owner's request). **The owner approved it as prepared on 2026-12-16**; the approval is recorded in
the file's `review` block and covers exactly the content with that `contentSha256`. This page is
kept as the record of what the inventory claims and what a review looks at, and for the next
review: if the inventory changes, or a draft is prepared for a new runtime, packaging stops with

```
Python native notices need a reviewed darwin-arm64 runtime inventory before packaging:
python-runtime-3.13.18-darwin-arm64.json is a draft (review status "draft")
```

until the review below is recorded again.

The reviewed Windows inventory (`python-runtime-3.13.18.json`) is untouched and is not used on macOS.

## What the inventory claims, and where each claim comes from

| Claim | Evidence to check |
|---|---|
| The runtime is CPython 3.13.18, python-build-standalone build `20261026`, the same build the Windows review covers | `runtimeVersion`, `runtimeBuild`; the generator refuses any other interpreter. uv 0.13.6 and 0.13.7 download this build |
| Its build compiles in: bzip2, Expat, libffi, mpdecimal, OpenSSL 3.5, SQLite, libuuid, liblzma (xz), Zstandard; and uses autoconf, m4, pkgconf only as build tools | `targetManifest.needs` — the `aarch64-apple-darwin` entry of `cpython-unix/targets.yml` at the build's commit, pinned by SHA-256 |
| bzip2, Expat, libffi, mpdecimal, OpenSSL, SQLite, liblzma are the same versions from the same source archives as on Windows | Their records and notice texts are copied from the reviewed Windows inventory; the generator stops if the source archive or its checksum differs (`sharedWith`) |
| libuuid 1.0.3 (BSD-3-Clause) and Zstandard 1.5.7 (BSD-3-Clause) are macOS additions | `pythonbuild/downloads.json` (same pin as Windows) for version, license and source archive; notice text is the distributor's `LICENSE.libuuid.txt` / `LICENSE.zstd.txt` at the build's commit |
| zlib, libedit and ncurses are **not** distributed | `otool -L lib/libpython3.13.dylib` lists `/usr/lib/libz.1.dylib`, `/usr/lib/libedit.3.dylib`, `/usr/lib/libncurses.5.4.dylib`: the operating system's copies. The generator stops if the library loads anything outside `/usr/lib` and `/System/Library` |
| Tcl/Tk is **not** distributed | The runtime has it as separate libraries (`libtcl9.0.dylib`, `_tkinter`). `collect-python-licenses.py` stops the build if PyInstaller collected any of them (it does not today: the bundle's only runtime library is `libpython3.13.dylib`) |
| libuv 1.52.1 (MIT) is distributed, inside uvloop | uvloop is installed only off Windows and links libuv statically; its wheel carries uvloop's notices but not libuv's. Version: the installed uvloop reports it at run time. Notices: `LICENSE` and `LICENSE-extra` at the commit uvloop 0.23.0 pins as its `vendor/libuv` submodule |
| The bundle was built from this exact runtime | `runtimeBinarySha256` is the SHA-256 of the runtime's `lib/libpython3.13.dylib`. The build records the runtime file it read; the packager requires an exact match. (The copy inside the bundle is re-signed by PyInstaller and differs byte for byte, so it cannot be compared directly as on Windows.) |
| ↳ limit found after approval | That SHA-256 is specific to the Mac and account the inventory was prepared on: uv writes the install path into the library when it installs the runtime. Elsewhere the same upstream build fails this check (see `README.md`, "Known limit of the macOS inventory"). A path-independent value would change this file and need a new review |

## What to look at before approving

1. **The notice texts.** Open the inventory and read `texts` for libuuid, Zstandard and the two libuv files — these three were pinned on first fetch and have not been read by a person. The other seven components' texts are byte-identical to the Windows inventory.
2. **License identifiers.** `BSD-3-Clause` for libuuid and Zstandard, `MIT` for libuv are taken from upstream metadata. Zstandard is dual-licensed upstream (BSD-3-Clause or GPL-2.0); the distributor's notice file carries the BSD text. Confirm the choice.
3. **Source-archive notices.** For the Windows components the review pinned both the distributor's notice and the notice inside the source archive. For libuuid and Zstandard this draft has only the distributor's notice.
4. **Whether Zstandard should be listed at all.** CPython 3.13 has no zstd module; the entry is a conservative superset (see its `scope`).
5. **Python packages with native code that are the same on both platforms.** lxml (libxml2, libxslt), PyYAML (libyaml), httptools (llhttp), websockets, hypothesis: their notices come from each wheel's own license files, exactly as in the Windows build. This draft does not add to that. If the Windows review relied on something Windows-specific for these, it needs the macOS counterpart.
6. **The Rust inventories** (`python-native.json`: pydantic-core, rpds-py, watchfiles) are described as conservative supersets built from each project's lock file. Confirm they cover the macOS-only crates (for watchfiles: FSEvents/kqueue backends).
7. **Electron and Chromium on macOS** ship their own notice files (`LICENSE.electron.txt`, `LICENSES.chromium.html`) in the app bundle, as on Windows. Not part of this inventory.
8. **Signing and notarization** are separate from this review. The build signs ad hoc unless `MAC_SIGN_IDENTITY` is set.

## Recording the review

When the inventory is right as it stands, edit its `review` block and change nothing else:

```json
"review": {
  "status": "reviewed",
  "reviewedBy": "<name>",
  "reviewedOn": "<YYYY-MM-DD>",
  "contentSha256": "<leave as it is>",
  "checklist": "desktop/licenses/REVIEW-darwin-arm64.md"
}
```

`contentSha256` is the digest of everything in the file except `review`. If anything else changes
afterwards — by hand or by running the generator against different upstream data — the packager
reports that the inventory changed after it was reviewed and stops again.

Then, on an Apple Silicon Mac with uv 0.13.6 or 0.13.7:

```bash
backend/.venv/bin/python desktop/scripts/prepare-python-runtime-licenses-macos.py --check
cd desktop && ./build.sh                       # dist/coredotdocs-<version>-arm64.dmg
node scripts/smoke-app-win.cjs && node scripts/smoke-mcp-win.cjs
```

and update `desktop/licenses/README.md` ("The reviewed Python native runtime platform is currently
Windows x64") to name macOS arm64 as reviewed.
