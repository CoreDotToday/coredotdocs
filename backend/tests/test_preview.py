"""파일 안의 미리보기 사본이 지금 내용을 따라가는지 (engine/preview.py).

rhwp 엔진은 연 파일의 미리보기 글·그림을 그대로 다시 써 넣는다: 본문과 어긋나는 미리보기를 심은 HWPX를 열어 내보내면 그 미리보기가
그대로 나온다(HWPX·HWP 모두, 2026-12 rhwp 0.8.7로 확인). 그래서 서버가 리비전을 받을 때 맞춘다.
"""

from __future__ import annotations

import io
import struct
import zipfile
import zlib

import pytest

from app.engine.loader import load_document
from app.engine.preview import BLANK_PNG, PREVIEW_IMAGE, PREVIEW_TEXT, PREVIEW_TEXT_CHARS, drop_docx_thumbnail, is_blank_image, refresh_hwpx_preview

from tests.conftest import build_hwpx, paragraph
from tests.test_api import client  # noqa: F401  (통합 테스트의 앱·DB 픽스처)

pytestmark = pytest.mark.db

STALE = "지운 줄 알았던 비밀 문장"


def _png(width: int, height: int) -> bytes:
    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    rows = b"".join(b"\x00" + b"\xff\x00\x00" * width for _ in range(height))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")


def _with_entries(data: bytes, extra: dict[str, bytes]) -> bytes:
    """zip에 항목을 더한(또는 바꾼) 사본 — 편집기가 낡은 미리보기를 실어 보낸 파일을 흉내 낸다."""
    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(data)) as src, zipfile.ZipFile(out, "w") as dst:
        for info in src.infolist():
            if info.filename not in extra:
                dst.writestr(info, src.read(info.filename))
        for name, body in extra.items():
            dst.writestr(zipfile.ZipInfo(name, date_time=(2026, 12, 1, 9, 0, 0)), body, compress_type=zipfile.ZIP_DEFLATED)
    return out.getvalue()


def _read(data: bytes, name: str) -> bytes:
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        return zf.read(name)


def test_blank_png_is_a_valid_one_pixel_png():
    assert is_blank_image(BLANK_PNG)
    assert not is_blank_image(_png(3, 2))
    assert not is_blank_image(b"not a png")
    # IDAT이 풀려 한 줄(필터 0 + 흰 화소)이 되는지
    idat = BLANK_PNG[BLANK_PNG.index(b"IDAT") + 4 : BLANK_PNG.index(b"IEND") - 8]
    assert zlib.decompress(idat) == b"\x00\xff\xff\xff"


def test_stale_preview_text_and_picture_are_replaced():
    body = "".join(paragraph(t) for t in ["남은 첫 문단", "남은 둘째 문단"])
    stale = _with_entries(build_hwpx(body), {PREVIEW_TEXT: STALE.encode(), PREVIEW_IMAGE: _png(3, 2)})
    doc = load_document(stale, "a.hwpx")
    fresh = refresh_hwpx_preview(stale, doc.plain_text())

    text = _read(fresh, PREVIEW_TEXT).decode()
    assert STALE not in text and "남은 첫 문단" in text and "남은 둘째 문단" in text
    assert _read(fresh, PREVIEW_IMAGE) == BLANK_PNG
    assert STALE.encode() not in fresh and STALE.encode("utf-16le") not in fresh

    # 다른 항목은 내용·순서·압축 방식이 그대로다
    with zipfile.ZipFile(io.BytesIO(stale)) as a, zipfile.ZipFile(io.BytesIO(fresh)) as b:
        assert [i.filename for i in a.infolist()] == [i.filename for i in b.infolist()]
        assert b.infolist()[0].filename == "mimetype" and b.infolist()[0].compress_type == zipfile.ZIP_STORED
        for ia, ib in zip(a.infolist(), b.infolist()):
            assert ia.compress_type == ib.compress_type and ia.date_time == ib.date_time
            if ia.filename not in (PREVIEW_TEXT, PREVIEW_IMAGE):
                assert a.read(ia.filename) == b.read(ib.filename)
    # 고친 결과도 읽히고 본문은 같다
    assert load_document(fresh, "a.hwpx").plain_text() == doc.plain_text()


def test_refresh_is_deterministic_and_idempotent():
    stale = _with_entries(build_hwpx(paragraph("본문")), {PREVIEW_TEXT: STALE.encode(), PREVIEW_IMAGE: _png(3, 2)})
    text = load_document(stale, "a.hwpx").plain_text()
    once = refresh_hwpx_preview(stale, text)
    assert once == refresh_hwpx_preview(stale, text)  # 같은 입력 → 같은 바이트 (리비전 "같은 내용" 비교가 기대는 성질)
    assert refresh_hwpx_preview(once, text) is once  # 이미 맞으면 받은 바이트 그대로


def test_matching_preview_and_missing_preview_are_left_alone():
    plain = build_hwpx(paragraph("본문"))
    text = load_document(plain, "a.hwpx").plain_text()
    assert refresh_hwpx_preview(plain, text) is plain  # 미리보기 글이 없는 파일에는 만들지 않는다
    current = _with_entries(plain, {PREVIEW_TEXT: text[:PREVIEW_TEXT_CHARS].encode(), PREVIEW_IMAGE: _png(3, 2)})
    assert refresh_hwpx_preview(current, text) is current  # 글이 맞으면 그림도 그 내용의 것으로 본다


def test_preview_text_is_cut_to_the_length_hangul_keeps():
    long_body = "".join(paragraph("가" * 400) for _ in range(5))
    stale = _with_entries(build_hwpx(long_body), {PREVIEW_TEXT: b"old"})
    fresh = refresh_hwpx_preview(stale, load_document(stale, "a.hwpx").plain_text())
    assert len(_read(fresh, PREVIEW_TEXT).decode()) == PREVIEW_TEXT_CHARS


def test_server_side_edit_refreshes_text_and_blanks_a_stale_picture():
    stale = _with_entries(build_hwpx(paragraph("비밀 문단") + paragraph("남는 문단")), {PREVIEW_TEXT: "비밀 문단\n남는 문단".encode(), PREVIEW_IMAGE: _png(3, 2)})
    doc = load_document(stale, "a.hwpx")
    from app.engine import commands

    commands.replace_text(doc, "비밀 문단", "")
    saved = doc.to_bytes()
    assert "비밀".encode() not in _read(saved, PREVIEW_TEXT)
    assert _read(saved, PREVIEW_IMAGE) == BLANK_PNG


def test_editor_push_never_stores_a_stale_preview(client):
    """편집기가 낡은 미리보기를 실은 파일을 올려도 저장된 리비전과 내려받은 파일에는 지운 글이 없다. 같은 것을 다시 올리면 리비전이 늘지 않는다."""
    original = _with_entries(build_hwpx(paragraph(STALE) + paragraph("남은 문단")), {PREVIEW_TEXT: f"{STALE}\n남은 문단".encode(), PREVIEW_IMAGE: _png(3, 2)})
    r = client.post("/api/documents", files={"file": ("a.hwpx", original, "application/hwp+zip")})
    assert r.status_code == 201, r.text
    doc_id = r.json()["id"]
    assert client.get(f"/api/documents/{doc_id}/download").content == original  # 올린 원본은 손대지 않는다

    # 편집기에서 첫 문단을 지웠다: 본문에는 없지만 엔진이 옛 미리보기를 그대로 실어 보낸다
    pushed = _with_entries(build_hwpx(paragraph("남은 문단")), {PREVIEW_TEXT: f"{STALE}\n남은 문단".encode(), PREVIEW_IMAGE: _png(3, 2)})
    assert STALE.encode() in _read(pushed, PREVIEW_TEXT)
    r = client.post(f"/api/documents/{doc_id}/revisions", files={"file": ("a.hwpx", pushed, "application/hwp+zip")})
    assert r.status_code == 201 and r.json() == {"revision_seq": 2, "changed": True}
    stored = client.get(f"/api/documents/{doc_id}/download").content
    assert STALE.encode() not in _read(stored, PREVIEW_TEXT)
    assert "남은 문단".encode() in _read(stored, PREVIEW_TEXT)
    assert _read(stored, PREVIEW_IMAGE) == BLANK_PNG

    r = client.post(f"/api/documents/{doc_id}/revisions", files={"file": ("a.hwpx", pushed, "application/hwp+zip")})
    assert r.status_code == 201 and r.json() == {"revision_seq": 2, "changed": False}


# DOCX -----------------------------------------------------------------------------

RELS_WITH_THUMBNAIL = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail" Target="docProps/thumbnail.jpeg"/>'
    "</Relationships>"
)


def _docx_with_thumbnail() -> bytes:
    from app.engine.loader import create_blank

    return _with_entries(create_blank("docx", "축소판 시험").to_bytes(), {"_rels/.rels": RELS_WITH_THUMBNAIL.encode(), "docProps/thumbnail.jpeg": b"\xff\xd8\xff\xe0 old first page \xff\xd9"})


def test_docx_thumbnail_and_its_relationship_are_dropped():
    data = _docx_with_thumbnail()
    cleaned = drop_docx_thumbnail(data)
    with zipfile.ZipFile(io.BytesIO(cleaned)) as zf:
        assert "docProps/thumbnail.jpeg" not in zf.namelist()
        rels = zf.read("_rels/.rels").decode()
    assert "thumbnail" not in rels and "officeDocument" in rels
    assert b"old first page" not in cleaned
    assert load_document(cleaned, "a.docx").plain_text() == load_document(data, "a.docx").plain_text()
    assert drop_docx_thumbnail(cleaned) is cleaned  # 축소판이 없으면 그대로
    assert drop_docx_thumbnail(data) == cleaned  # 같은 입력 → 같은 바이트


def test_docx_revisions_do_not_keep_the_old_thumbnail(client):
    data = _docx_with_thumbnail()
    r = client.post("/api/documents", files={"file": ("a.docx", data, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")})
    assert r.status_code == 201, r.text
    doc_id = r.json()["id"]
    assert client.get(f"/api/documents/{doc_id}/download").content == data  # 올린 원본은 손대지 않는다
    r = client.post("/api/tools/insert_content", json={"arguments": {"document_id": doc_id, "markdown": "더한 문단"}})
    assert r.status_code == 200 and not r.json().get("isError"), r.text
    assert b"old first page" not in client.get(f"/api/documents/{doc_id}/download").content
