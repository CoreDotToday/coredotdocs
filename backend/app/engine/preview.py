"""문서 파일 안의 미리보기 사본을 지금 내용에 맞춘다 — HWPX의 Preview/PrvText.txt·Preview/PrvImage.png, DOCX의 docProps/thumbnail.*.

미리보기는 다른 프로그램(탐색기 축소판·검색 색인)이 본문을 열지 않고 읽는 사본이다. 한글은 저장할 때마다 둘을 다시 만들지만,
rhwp 엔진(0.8.7)은 연 파일의 미리보기를 그대로 다시 써 넣는다 — 본문에서 글을 지우고 저장해도 지운 글이 파일 안에 읽을 수 있게 남는다.
그래서 편집기가 내보낸 파일을 리비전으로 받을 때와 서버가 고친 문서를 쓸 때, 글은 지금 본문에서 다시 뽑고 그림은 낡은 것이면 비운다.
(새 그림은 화면이 있는 쪽에서만 그릴 수 있다: 데스크톱·웹 화면이 저장할 때 첫 쪽을 그려 넣는다 — frontend/src/lib/hwpx-preview.ts.)

DOCX도 같다: Word(특히 macOS)가 넣는 첫 쪽 축소판(docProps/thumbnail.jpeg 등)은 본문을 고쳐도 그대로 남는다. 고친 리비전에서는
그 부분과 그것을 가리키는 관계를 뺀다(없어도 되는 부분이다; Word는 저장할 때 다시 만든다).
"""

from __future__ import annotations

import io
import re
import struct
import zipfile
import zlib

PREVIEW_TEXT = "Preview/PrvText.txt"
PREVIEW_IMAGE = "Preview/PrvImage.png"
#: 미리보기 글의 길이. 한글 2024가 남기는 길이(UTF-16 2,044바이트 = 1,022자)에 맞춘다: 본문 사본을 필요 이상 남기지 않는다.
PREVIEW_TEXT_CHARS = 1022


def _png_chunk(kind: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)


#: 흰 1×1 PNG — 첫 쪽을 그릴 화면이 없을 때의 미리보기 그림 (엔진이 그림 없는 문서에 써 넣는 것과 같은 뜻)
BLANK_PNG = (
    b"\x89PNG\r\n\x1a\n"
    + _png_chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
    + _png_chunk(b"IDAT", zlib.compress(b"\x00\xff\xff\xff", 9))
    + _png_chunk(b"IEND", b"")
)


def preview_text(plain_text: str) -> bytes:
    """본문 글 → 미리보기 글 바이트 (UTF-8, 앞 1,022자)."""
    return plain_text[:PREVIEW_TEXT_CHARS].encode("utf-8")


def is_blank_image(data: bytes) -> bool:
    """1×1 PNG인가 (우리 것이든 엔진이 써 넣은 것이든 — 그릴 것이 없다는 표시라 낡을 수 없다)."""
    return len(data) >= 24 and data[:8] == b"\x89PNG\r\n\x1a\n" and data[12:16] == b"IHDR" and data[16:24] == struct.pack(">II", 1, 1)


def refresh_hwpx_preview(data: bytes, plain_text: str) -> bytes:
    """HWPX 바이트의 미리보기를 지금 본문에 맞춘 사본. 이미 맞으면 받은 바이트를 그대로 돌려준다.

    - 미리보기 글이 지금 본문과 다르면 다시 쓴다. 글 부분이 없는 파일에는 만들지 않는다(남아 있을 낡은 사본이 없다).
    - 미리보기 그림은 글이 어긋났을 때만 비운다: 글이 맞는 파일의 그림은 그 내용으로 만든 것으로 본다.
    - 다른 항목의 내용·순서·압축 방식·시각은 그대로다. 같은 입력이면 같은 바이트가 나온다(리비전의 "내용이 같은가" 비교에 쓰인다).
    """
    fresh = preview_text(plain_text)
    with zipfile.ZipFile(io.BytesIO(data)) as src:
        infos = src.infolist()
        names = {i.filename for i in infos}
        if PREVIEW_TEXT not in names or src.read(PREVIEW_TEXT) == fresh:
            return data
        out = io.BytesIO()
        with zipfile.ZipFile(out, "w") as dst:
            for info in infos:
                body = src.read(info.filename)
                if info.filename == PREVIEW_TEXT:
                    body = fresh
                elif info.filename == PREVIEW_IMAGE and not is_blank_image(body):
                    body = BLANK_PNG
                copy = zipfile.ZipInfo(info.filename, date_time=info.date_time)
                copy.compress_type = info.compress_type
                copy.external_attr = info.external_attr
                copy.create_system = info.create_system
                dst.writestr(copy, body)
        return out.getvalue()


_THUMBNAIL_REL = re.compile(rb"<Relationship\b[^>]*\bType=\"[^\"]*/metadata/thumbnail\"[^>]*/>|<Relationship\b[^>]*\bType=\"[^\"]*/metadata/thumbnail\"[^>]*>\s*</Relationship>")
_TARGET = re.compile(rb"\bTarget=\"([^\"]+)\"")


def drop_docx_thumbnail(data: bytes) -> bytes:
    """DOCX 바이트에서 첫 쪽 축소판(패키지 관계 metadata/thumbnail이 가리키는 부분)을 뺀 사본. 축소판이 없으면 그대로 돌려준다.

    다른 항목의 내용·순서·압축 방식·시각은 그대로이고, 같은 입력이면 같은 바이트가 나온다.
    """
    with zipfile.ZipFile(io.BytesIO(data)) as src:
        infos = src.infolist()
        names = {i.filename for i in infos}
        if "_rels/.rels" not in names:
            return data
        rels = src.read("_rels/.rels")
        found = list(_THUMBNAIL_REL.finditer(rels))
        if not found:
            return data
        targets = set()
        for m in found:
            t = _TARGET.search(m.group(0))
            if t:
                targets.add(t.group(1).decode("utf-8", "replace").lstrip("/"))
        out = io.BytesIO()
        with zipfile.ZipFile(out, "w") as dst:
            for info in infos:
                if info.filename in targets:
                    continue
                body = _THUMBNAIL_REL.sub(b"", rels) if info.filename == "_rels/.rels" else src.read(info.filename)
                copy = zipfile.ZipInfo(info.filename, date_time=info.date_time)
                copy.compress_type = info.compress_type
                copy.external_attr = info.external_attr
                copy.create_system = info.create_system
                dst.writestr(copy, body)
        return out.getvalue()
