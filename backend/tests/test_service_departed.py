"""탈퇴한 회원의 문서 지우기 (app/services/departed.py)."""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from sqlalchemy import select

from app import accounts
from app.config import settings
from app.db import SessionLocal
from app.models import AiSession, Asset, BlockIndex, Document, MemberRecord, Revision, ToolCall
from app.services import departed
from tests.fake_account import FakeAccount
from tests.test_api import client  # noqa: F401
from tests.test_service_auth import PNG, call_tool, login, service  # noqa: F401

ALICE = BOB = ""  # world가 정한다
DAY0 = datetime(2027, 1, 1, tzinfo=timezone.utc)


@pytest.fixture
def world(service, monkeypatch):  # noqa: F811
    """앨리스와 밥이 문서·그림·도구 기록·AI 토큰을 가진다. 매번 새 회원이다 — DB에 있던 다른 문서는 건드리지 않는다."""
    global ALICE, BOB
    tag = uuid.uuid4().hex[:12]
    ALICE, BOB = f"user_a{tag}", f"user_b{tag}"
    ids = {}
    for user in (ALICE, BOB):
        ids[user] = service.post("/api/documents/new", json={"title": user, "markdown": "비밀 글", "format": "hwpx"}, headers=login(user)).json()["id"]
        assert service.post(f"/api/documents/{ids[user]}/images", files={"file": ("a.png", PNG, "image/png")}, headers=login(user)).status_code in (200, 201)
        call_tool(service, "replace_text", {"document_id": ids[user], "find": "비밀", "replace": "고친"}, login(user))
        assert service.post("/api/ai/sessions", json={"name": "내 AI", "document_ids": None}, headers=login(user)).status_code in (200, 201)
    fake = FakeAccount()
    fake.members = {ALICE: "active", BOB: "active"}
    monkeypatch.setattr(accounts, "_request", fake.account)
    fake.ids = ids
    return fake


def sweep(day):
    with SessionLocal() as db:
        return departed.sweep(db, DAY0 + timedelta(days=day))


def owners():
    with SessionLocal() as db:
        return set(db.scalars(select(Document.owner_id).where(Document.owner_id.in_((ALICE, BOB)))))


def record(user=None):
    with SessionLocal() as db:
        return db.get(MemberRecord, user or ALICE)


def test_documents_go_thirty_days_after_leaving_and_nobody_elses(world):
    assert sweep(0) == 0
    world.members[ALICE] = "deleted"
    assert [sweep(d) for d in (1, 15, 30)] == [0, 0, 0]
    assert owners() == {ALICE, BOB}
    assert sweep(31) == 1
    assert owners() == {BOB}
    gone, kept = uuid.UUID(world.ids[ALICE]), uuid.UUID(world.ids[BOB])
    with SessionLocal() as db:
        for model in (Revision, BlockIndex, Asset, ToolCall):
            found = set(db.scalars(select(model.document_id).where(model.document_id.in_((gone, kept)))))
            assert found == {kept}, model
        assert set(db.scalars(select(AiSession.owner_id).where(AiSession.owner_id.in_((ALICE, BOB))))) == {BOB}
    assert record() is None  # 문제가 없던 회원은 기록도 남기지 않는다
    assert record(BOB) is not None


def test_coming_back_resets_the_clock(world):
    world.members[ALICE] = "deleted"
    sweep(0)
    world.members[ALICE] = "active"
    sweep(20)
    world.members[ALICE] = "deleted"
    assert sweep(25) == 0 and sweep(40) == 0
    assert ALICE in owners()


@pytest.mark.parametrize("how", ["회원 서버가 죽음", "원장에 없음", "확인하니 탈퇴가 아님", "재확인 실패"])
def test_when_unsure_nothing_is_deleted(world, monkeypatch, how):
    world.members[ALICE] = "deleted"
    sweep(0)
    real = world.account
    if how == "회원 서버가 죽음":
        world.down = True
        with pytest.raises(httpx.HTTPError):
            sweep(60)
    else:
        def reply(method, path, timeout, body=None):
            if path.endswith("/batch"):
                return real(method, path, timeout, body)
            if how == "재확인 실패":
                raise httpx.ReadTimeout("slow")
            return world._reply(404) if how == "원장에 없음" else world._reply(200, {"member": {"status": "active"}})

        monkeypatch.setattr(accounts, "_request", reply)
        assert sweep(60) == 0
    assert ALICE in owners()


def test_suspension_alone_deletes_nothing(world):
    world.members[ALICE] = "suspended"
    assert sweep(0) == 0 and sweep(400) == 0
    assert ALICE in owners()


def test_members_under_investigation_wait(world, monkeypatch):
    monkeypatch.setattr(settings, "hold_members", [ALICE])
    world.members[ALICE] = "deleted"
    assert sweep(0) == 0 and sweep(100) == 0
    assert ALICE in owners()
    monkeypatch.setattr(settings, "hold_members", [])
    assert sweep(101) == 1
    assert ALICE not in owners()
    assert record().flagged


def test_abuse_record_stays_a_year_without_content(world):
    world.members[ALICE] = "suspended"
    sweep(0)
    world.members[ALICE] = "deleted"
    sweep(10)
    assert sweep(40) == 1
    kept = record()
    assert kept.suspended_at and kept.deleted_at and kept.purged_at
    assert set(MemberRecord.__table__.columns.keys()) == {"member_id", "first_used_at", "last_used_at", "suspended_at", "flagged", "deleted_at", "purged_at"}
    sweep(374)
    assert record() is not None
    sweep(375)
    assert record() is None


def test_use_is_recorded(service, monkeypatch):  # noqa: F811
    monkeypatch.setattr(accounts, "_request", FakeAccount().account)
    user = f"user_{uuid.uuid4().hex[:12]}"
    accounts._send_touch(user)
    first = record(user).first_used_at
    accounts._send_touch(user)
    assert record(user).first_used_at == first and record(user).last_used_at >= first
