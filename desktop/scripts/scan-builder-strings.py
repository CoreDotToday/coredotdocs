"""Scan a packaged app for strings that identify the person or machine that built it.

A package built on a personal computer can carry that computer's paths: Next.js writes the project
folder into its server files, and uv writes the runtime's install folder into Python's sysconfig data,
which PyInstaller compresses into the executable where a plain text search does not see it.

Usage (with the backend environment, which has PyInstaller):
    backend/.venv/bin/python desktop/scripts/scan-builder-strings.py <app or folder> <string> [<string> ...]
for example the account name and the home folder. Looks in every file's raw bytes (UTF-8 and UTF-16LE,
case-insensitive), in file names and link targets, inside zip archives, and inside PyInstaller archives
(the executable's package and its compressed module archive). Exit status 1 when anything is found.
"""
import io
import os
import sys
import zipfile


def variants(needle: str) -> list[bytes]:
    return [needle.lower().encode("utf8"), needle.lower().encode("utf-16-le")]


def hit(data: bytes, needles: list[bytes]) -> bool:
    lowered = data.lower()
    return any(n in lowered for n in needles)


def scan_pyinstaller(path: str, needles: list[bytes], found: list[str], counts: dict) -> None:
    from PyInstaller.archive.readers import CArchiveReader

    try:
        archive = CArchiveReader(path)
    except Exception:
        return
    counts["pyinstaller archives"] += 1
    for name, entry in archive.toc.items():
        typecode = entry[4]
        if typecode == "z":
            pyz = archive.open_embedded_archive(name)
            for module in pyz.toc:
                counts["compressed modules"] += 1
                try:
                    data = pyz.extract(module, raw=True)
                except Exception as error:  # an unreadable entry is a finding, not a pass
                    found.append(f"{path}!{name}!{module} (unreadable: {error})")
                    continue
                if data and hit(data, needles):
                    found.append(f"{path}!{name}!{module}")
        else:
            counts["package entries"] += 1
            data = archive.extract(name)
            if data and hit(data, needles):
                found.append(f"{path}!{name}")


def main() -> int:
    root, needles = sys.argv[1], [v for n in sys.argv[2:] for v in variants(n)]
    found: list[str] = []
    counts = {"files": 0, "zip entries": 0, "pyinstaller archives": 0, "package entries": 0, "compressed modules": 0}
    for folder, _, names in os.walk(root):
        for name in names:
            path = os.path.join(folder, name)
            if os.path.islink(path):
                if hit(os.readlink(path).encode("utf8"), needles):
                    found.append(f"{path} (link target)")
                continue
            counts["files"] += 1
            if hit(name.encode("utf8"), needles):
                found.append(f"{path} (file name)")
            with open(path, "rb") as handle:
                data = handle.read()
            if hit(data, needles):
                found.append(path)
            if data[:4] == b"PK\x03\x04":
                try:
                    with zipfile.ZipFile(io.BytesIO(data)) as archive:
                        for info in archive.infolist():
                            counts["zip entries"] += 1
                            if hit(info.filename.encode("utf8"), needles) or hit(archive.read(info), needles):
                                found.append(f"{path}!{info.filename}")
                except zipfile.BadZipFile:
                    pass
            if os.access(path, os.X_OK) and data[:4] in (b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe", b"MZ\x90\x00"):
                scan_pyinstaller(path, needles, found, counts)
    print(", ".join(f"{value} {key}" for key, value in counts.items()))
    for line in found:
        print("FOUND", line)
    print(f"{len(found)} findings")
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main())
