# Desktop dependency notices

`after-pack.js` generates `resources/THIRD-PARTY-NOTICES.txt`, a machine-readable
`resources/third-party-manifest.json`, and the complete notice files under
`resources/licenses/`. Original upstream copyright contacts are retained. These
contacts are third-party attribution, not the application's contact information.

Packaging is offline. It collects the installed frontend runtime dependency
closure, explicitly includes CanvasKit and noble/hashes bundled by rhwp-studio,
and includes nested licenses such as Next's compiled dependencies. Small npm
archives that omit license files have version-pinned supplements with provenance;
`client-only`'s absent copyright statement is documented without inventing an owner.

Python notices are captured immediately after PyInstaller by
`scripts/collect-python-licenses.py --write`. This records the exact Python version,
standalone build, exposed native library versions, distribution inputs and output
file hashes. Packaging verifies the copied backend against that snapshot and
consumes the build-only snapshot before signing. The published manifest hashes
license texts, which code signing does not change.

Desktop builds use the uv-managed version in `scripts/python-version.txt`.
The same version number maps to different python-build-standalone builds depending
on the uv release: for CPython 3.13.18, uv 0.13.6 and 0.13.7 download build 20261026
(the reviewed one: OpenSSL 3.5.9, SQLite 3.53.1, Expat 2.9.0), uv 0.13.8 downloads
20261110 and uv 0.13.15 downloads 20261211 (its macOS arm64 build reports OpenSSL 3.5.10,
SQLite 3.55.0 and Expat 2.11.0).
Packaging stops on a build that differs from the reviewed inventory, so the release
workflow pins uv 0.13.7. Refresh the inventory before moving to a newer uv.
PostgreSQL native drivers are excluded; shared SQLAlchemy types remain available.
Next's unused HTTP image optimizer is disabled through supported configuration,
and sharp/libvips and the build-only SWC compiler are not distributed. Document
images continue to be rendered by the editors.

The checked-in native inventories deliberately cover conservative dependency
supersets. An entry is not a claim that every optional/native/development crate is
linked into the product. Source references, archive checksums, full notice text
hashes and published WASM hashes are retained for review.

To refresh after an upstream update, run from the repository root with the build
Python (Windows: `backend/.venv/Scripts/python.exe`; Unix: `backend/.venv/bin/python`):

```text
<python> desktop/scripts/prepare-rust-licenses.py
<python> desktop/scripts/prepare-python-native-licenses.py
<python> desktop/scripts/prepare-canvaskit-licenses.py
<python> desktop/scripts/prepare-python-runtime-licenses.py
<python> desktop/scripts/prepare-npm-supplement-licenses.py
```

Review the pinned versions, source grants, selected license alternatives and
required acknowledgements before committing regenerated inventories. Network
access occurs in these maintainer preparation commands; verified downloads are
cached under ignored build output. A version/hash mismatch or missing notice
stops packaging rather than silently using an old inventory.

The reviewed Python native runtime platforms are currently **Windows x64** and
**macOS arm64** (reviewed 2026-12-16, see below). Packaging on any other platform
(macOS x64, Linux) stops until an inventory for that platform is reviewed,
including platform-specific dependencies and their source notices. Adding a
platform hash entry alone is not a substitute for that review. Existing Windows
notice coverage must not be presented as native Mac validation.

Each other platform has its own file, `python-runtime-<version>-<platform>-<arch>.json`,
with a `review` record. The packager accepts it only when the status is `reviewed`,
a reviewer and date are named, and the content still has the digest that was
reviewed. **macOS arm64** (`python-runtime-3.13.18-darwin-arm64.json`) was prepared
on 2026-12-16 by `scripts/prepare-python-runtime-licenses-macos.py` and approved by
the owner the same day; the approval is recorded in its `review` block.
`REVIEW-darwin-arm64.md` lists what the inventory claims, the evidence for each
claim and what a review looks at. Regenerating it against different upstream data
changes its digest and stops packaging until it is reviewed again. Off Windows the
packager compares the runtime library the build read, not the bundled copy, because
PyInstaller re-signs Mach-O files.

**Known limit of the macOS inventory: it only passes on the Mac it was prepared on.**
uv writes the install path into `lib/libpython3.13.dylib` when it installs the runtime
(the library's install name), so the recorded `runtimeBinarySha256` differs on every
machine and user account. On any other Mac, including GitHub's macOS runners, the same
python-build-standalone build stops with `Native Python binary does not match reviewed
runtime` (release-build run 49706424495, 2026-12-16). The 1.1.0 disk image was therefore
built on that Mac, from a clean checkout of the release tag outside the home folder.
Fixing this means recording a value that does not depend on the path (for example a
digest of the library's code and data sections), which changes the inventory's content
and needs the owner's review again; until then the workflow's macOS job runs only on request.

Run `node --test desktop/scripts/collect-licenses.test.cjs` for corruption,
missing-file, unexpected-binary and copied-WASM regression checks.
