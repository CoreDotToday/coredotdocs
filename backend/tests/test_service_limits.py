"""서비스 모드의 한도: 1분 요청 수, 동시 채팅, 오래된 리비전 정리와 그 뒤의 되돌리기."""

from __future__ import annotations

import io
import threading
import uuid
import zipfile
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import event, update

from app import limits
from app.config import settings
from app.db import SessionLocal, engine
from app.models import Revision
from app.services.retention import prune_revisions
from tests.test_service_auth import alice_doc, call_tool, client, login, service  # noqa: F401

NOW = datetime(2027, 3, 1, 3, 0, tzinfo=timezone.utc)  # 한국 시간 정오


@pytest.fixture(autouse=True)
def fresh_limits():
    limits.reset()
    yield
    limits.reset()


@pytest.fixture
def clock(monkeypatch):
    now = [1000.0]
    monkeypatch.setattr(limits.time, "monotonic", lambda: now[0])
    return now


# 요청 수 ---------------------------------------------------------------------


def test_requests_are_limited_per_member_and_refill(service, monkeypatch):  # noqa: F811
    monkeypatch.setattr(settings, "user_requests_per_minute", 3)
    codes = [service.get("/api/documents", headers=login()).status_code for _ in range(4)]
    assert codes == [200, 200, 200, 429]
    r = service.get("/api/documents", headers=login())
    assert r.json()["detail"]["code"] == "RATE_LIMITED" and 1 <= int(r.headers["Retry-After"]) <= 20
    assert service.get("/api/documents", headers=login("user_bob")).status_code == 200  # 남의 몫을 쓰지 않는다


def test_bucket_refills_with_time_and_never_overflows(monkeypatch, clock):
    monkeypatch.setattr(settings, "user_requests_per_minute", 60)
    for _ in range(60):
        limits.hit("user_a", "request")
    with pytest.raises(limits.RateLimited) as e:
        limits.hit("user_a", "request")
    assert e.value.retry_after == 1
    clock[0] += 1
    limits.hit("user_a", "request")
    clock[0] += 3600
    for _ in range(60):
        limits.hit("user_a", "request")
    with pytest.raises(limits.RateLimited):
        limits.hit("user_a", "request")


def test_new_files_have_their_own_limit_and_saving_does_not_count(service, alice_doc, sample_hwpx, monkeypatch):  # noqa: F811
    monkeypatch.setattr(settings, "user_creates_per_minute", 1)
    limits.reset()
    body = {"title": "새 문서", "markdown": "", "format": "hwpx"}
    assert service.post("/api/documents/new", json=body, headers=login()).status_code == 201
    assert service.post("/api/documents/new", json=body, headers=login()).status_code == 429
    upload = {"file": ("a.hwpx", sample_hwpx, "application/hwp+zip")}
    assert service.post("/api/documents", files=upload, headers=login()).status_code == 429
    assert service.post(f"/api/documents/{alice_doc}/images", files={"file": ("a.png", b"x", "image/png")}, headers=login()).status_code == 429
    text, err = call_tool(service, "create_document", {"title": "AI", "markdown": "", "format": "hwpx"}, login())
    assert err and "너무 잦습니다" in text
    # 이미 연 문서의 저장은 막지 않는다 — 쓰던 글을 잃는다
    assert service.post(f"/api/documents/{alice_doc}/revisions", files=upload, headers=login()).status_code == 201


def test_local_mode_has_no_limit(client, monkeypatch):  # noqa: F811
    monkeypatch.setattr(settings, "user_requests_per_minute", 1)
    assert [client.get("/api/documents").status_code for _ in range(5)] == [200] * 5


def test_concurrent_chats_are_limited_and_released(service, alice_doc, monkeypatch):  # noqa: F811
    from app.api import chat

    monkeypatch.setattr(settings, "user_concurrent_chats", 1)
    body = {"document_id": alice_doc, "message": "안녕"}
    headers = {**login(), "X-CDT-Key": "cdt_test"}
    seen: list[int] = []

    def slow(db, **kw):  # 첫 채팅이 도는 동안 둘째를 보낸다
        if not seen:
            seen.append(0)
            done = threading.Event()
            threading.Thread(target=lambda: (seen.append(_start_status()), done.set())).start()
            assert done.wait(5)

    def _start_status() -> int:
        try:
            limits.start_chat("user_alice")
        except limits.RateLimited:
            return 429
        return 200

    monkeypatch.setattr(chat, "run_chat", slow)
    assert service.post("/api/ai/chat", json=body, headers=headers).status_code == 200
    assert seen == [0, 429]
    assert service.post("/api/ai/chat", json=body, headers=headers).status_code == 200  # 끝나면 자리가 난다

    def broken(db, **kw):
        raise RuntimeError("모델 오류")

    monkeypatch.setattr(chat, "run_chat", broken)
    for _ in range(3):  # 실패해도 자리를 돌려준다
        assert service.post("/api/ai/chat", json=body, headers=headers).status_code == 200


# 리비전 정리 ------------------------------------------------------------------


def _version(sample: bytes, n: int) -> bytes:
    """내용이 다른 HWPX (첫 문단의 글을 바꾼다)."""
    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(sample)) as src, zipfile.ZipFile(out, "w") as dst:
        for item in src.infolist():
            data = src.read(item)
            if item.filename == "Contents/section0.xml":
                data = data.replace(b"</hp:t>", f" v{n}</hp:t>".encode(), 1)
            dst.writestr(item, data)
    return out.getvalue()


def _history(c, doc: str, sample: bytes, ages: list[timedelta], headers) -> None:
    """리비전을 len(ages)개로 만들고 만든 때를 바꾼다 (1번이 올린 파일)."""
    for n in range(2, len(ages) + 1):
        r = c.post(f"/api/documents/{doc}/revisions", files={"file": ("a.hwpx", _version(sample, n), "application/hwp+zip")}, headers=headers)
        assert r.status_code == 201 and r.json() == {"revision_seq": n, "changed": True}, r.text
    with SessionLocal() as db:
        for seq, age in enumerate(ages, 1):
            db.execute(update(Revision).where(Revision.document_id == uuid.UUID(doc), Revision.seq == seq).values(created_at=NOW - age))
        db.commit()


def _seqs(c, doc, headers):
    return [r["seq"] for r in c.get(f"/api/documents/{doc}/revisions", headers=headers).json()]


def _prune(days=30):
    """client 픽스처가 모듈 단위라 앞 시험의 문서도 함께 정리된다 — 개수가 아니라 그 문서에 남은 것을 본다."""
    with SessionLocal() as db:
        return prune_revisions(db, days, NOW)


H, D = timedelta(hours=1), timedelta(days=1)


def test_prune_keeps_original_recent_and_last_of_each_day(service, alice_doc, sample_hwpx):  # noqa: F811
    # 1~3: 60일 전 같은 날 · 4,5: 50일 전 · 6: 31일 전 · 7,8: 10일 전 · 9: 지금
    _history(service, alice_doc, sample_hwpx, [60 * D + 2 * H, 60 * D + H, 60 * D, 50 * D + H, 50 * D, 31 * D, 10 * D + H, 10 * D, 0 * D], login())
    _prune(0)
    assert len(_seqs(service, alice_doc, login())) == 9  # 0이면 지우지 않는다
    _prune()
    assert _seqs(service, alice_doc, login()) == [1, 3, 5, 6, 7, 8, 9]
    assert _prune() == 0  # 다시 돌려도 그대로


def test_day_is_korean_time(service, alice_doc, sample_hwpx):  # noqa: F811
    # 한국 시간 정오 기준: 13시간 전은 전날 23시, 11시간 전은 그날 1시 (UTC로는 둘 다 전날)
    _history(service, alice_doc, sample_hwpx, [90 * D, 40 * D + 13 * H, 40 * D + 11 * H, 0 * D], login())
    _prune()
    assert _seqs(service, alice_doc, login()) == [1, 2, 3, 4]


def test_head_survives_even_if_everything_is_old(service, alice_doc, sample_hwpx):  # noqa: F811
    _history(service, alice_doc, sample_hwpx, [60 * D + 3 * H, 60 * D + 2 * H, 60 * D + H], login())
    before = service.get(f"/api/documents/{alice_doc}/download", headers=login()).content
    _prune()
    assert _seqs(service, alice_doc, login()) == [1, 3]
    assert service.get(f"/api/documents/{alice_doc}/download", headers=login()).content == before


def test_undo_follows_remaining_revisions_after_pruning(service, alice_doc, sample_hwpx):  # noqa: F811
    _history(service, alice_doc, sample_hwpx, [60 * D + 3 * H, 60 * D + 2 * H, 60 * D + H, 60 * D, 0 * D], login())
    _prune()
    assert _seqs(service, alice_doc, login()) == [1, 4, 5]
    url = f"/api/documents/{alice_doc}/undo"
    assert service.post(url, json={"steps": 1, "force": True}, headers=login()).json()["revision_seq"] == 6  # 4의 내용
    text, _ = call_tool(service, "read_document", {"document_id": alice_doc}, login())
    assert "v4" in text and "v5" not in text
    r = service.post(url, json={"steps": 2, "force": True}, headers=login())
    assert r.status_code == 409 and "1개뿐" in r.json()["detail"]["message"]
    assert service.post(url, json={"steps": 1, "force": True}, headers=login()).status_code == 200  # 1의 내용
    text, _ = call_tool(service, "read_document", {"document_id": alice_doc}, login())
    assert "v4" not in text
    assert service.post(url, json={"steps": 1, "force": True}, headers=login()).json()["detail"]["code"] == "NOTHING_TO_UNDO"


def test_undo_over_a_pruned_gap_asks_first(service, alice_doc, sample_hwpx):  # noqa: F811
    """정리된 구간에 사람이 고친 것이 있었는지 알 수 없으므로 AI 편집처럼 보여도 확인을 받는다."""
    _history(service, alice_doc, sample_hwpx, [60 * D + 2 * H, 60 * D + H, 60 * D], login())
    with SessionLocal() as db:
        db.execute(update(Revision).where(Revision.document_id == uuid.UUID(alice_doc), Revision.seq == 3).values(command={"tool": "replace_text"}))
        db.commit()
    _prune()
    assert _seqs(service, alice_doc, login()) == [1, 3]
    r = service.post(f"/api/documents/{alice_doc}/undo", json={"steps": 1}, headers=login())
    assert r.status_code == 409 and r.json()["detail"]["code"] == "FOREIGN_CHANGES" and "정리되어" in r.json()["detail"]["message"]
    assert service.post(f"/api/documents/{alice_doc}/undo", json={"steps": 1, "force": True}, headers=login()).status_code == 200


def test_listing_revisions_does_not_read_the_files(service, alice_doc):  # noqa: F811
    statements: list[str] = []
    listen = lambda conn, cur, sql, *a: statements.append(sql)  # noqa: E731
    event.listen(engine, "before_cursor_execute", listen)
    try:
        assert service.get(f"/api/documents/{alice_doc}/revisions", headers=login()).status_code == 200
    finally:
        event.remove(engine, "before_cursor_execute", listen)
    assert any("revisions" in s for s in statements) and not any("revisions.content" in s for s in statements)
