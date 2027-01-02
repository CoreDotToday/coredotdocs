"""탈퇴한 회원의 문서 지우기 (서비스 모드, 하루 한 번).

- 탈퇴를 처음 본 날부터 EDITOR_DEPARTED_KEEP_DAYS(30)일이 지나면 문서·그림·대화·도구 기록·AI 토큰을 지운다. 되돌릴 수 없다.
- 지우기 직전에 my.core.today에 한 번 더 묻는다. 상태를 읽지 못했거나 원장에 없는 회원은 지우지 않는다.
- 조사 중인 회원(EDITOR_HOLD_MEMBERS)은 목록에서 뺄 때까지 지우지 않는다.
- 이용이 정지된 적이 있거나 조사 대상이었던 회원만, 회원 번호와 시각(처음·마지막 이용, 정지, 탈퇴)을 탈퇴 뒤
  EDITOR_ABUSE_RECORD_DAYS(365)일까지 남긴다. 문서 내용은 남기지 않는다. 그 밖의 회원은 기록도 함께 지운다.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone

import httpx
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from .. import accounts
from ..config import settings
from ..db import SessionLocal
from ..models import AiSession, Document, MemberRecord, ToolCall
from .documents import DocumentService

log = logging.getLogger(__name__)
EVERY_S = 24 * 3600.0
FIRST_AFTER_S = 120.0
_BATCH = 100


def _aware(at: datetime) -> datetime:
    return at if at.tzinfo else at.replace(tzinfo=timezone.utc)  # SQLite는 시간대 없이 돌려준다


def seen(db: Session, user_id: str, now: datetime | None = None) -> None:
    """회원이 서비스를 쓴 시각. 한 시간에 한 번쯤 불린다(accounts.touch)."""
    now = now or datetime.now(timezone.utc)
    row = db.get(MemberRecord, user_id)
    if row is None:
        db.add(MemberRecord(member_id=user_id, first_used_at=now, last_used_at=now))
    else:
        row.last_used_at = now
    db.commit()


def _statuses(ids: list[str]) -> dict[str, str]:
    out: dict[str, str] = {}
    for i in range(0, len(ids), _BATCH):
        r = accounts._request("POST", "/api/v1/members/batch", 10.0, body={"ids": ids[i : i + _BATCH]})
        r.raise_for_status()
        out |= {m["id"]: m["status"] for m in r.json()["members"]}
    return out


def _still_deleted(member_id: str) -> bool:
    try:
        r = accounts._request("GET", f"/api/v1/members/{member_id}", 5.0)
        r.raise_for_status()
        return r.json()["member"]["status"] == "deleted"
    except (httpx.HTTPError, ValueError, KeyError, TypeError):
        return False


def _purge(db: Session, member_id: str) -> int:
    """회원의 것을 모두 지운다. 지운 문서 수."""
    service = DocumentService(db, member_id)
    ids = list(db.scalars(select(Document.id).where(Document.owner_id == member_id)))
    for document_id in ids:
        service.delete(document_id)
    sessions = select(AiSession.id).where(AiSession.owner_id == member_id)
    db.execute(delete(ToolCall).where(ToolCall.session_id.in_(sessions)).execution_options(synchronize_session=False))
    db.execute(delete(AiSession).where(AiSession.owner_id == member_id).execution_options(synchronize_session=False))
    db.commit()
    return len(ids)


def sweep(db: Session, now: datetime | None = None) -> int:
    """회원 상태를 맞추고 기한이 지난 것을 지운다. 지운 회원 수. 상태를 읽지 못하면 예외를 내고 아무것도 지우지 않는다."""
    now = now or datetime.now(timezone.utc)
    records = {r.member_id: r for r in db.scalars(select(MemberRecord))}
    owners = {*db.scalars(select(Document.owner_id).distinct()), *db.scalars(select(AiSession.owner_id).distinct())} - {None}
    for member_id in owners - records.keys():  # 이 기록이 생기기 전부터 쓰던 회원
        records[member_id] = MemberRecord(member_id=member_id, first_used_at=now, last_used_at=now)
        db.add(records[member_id])
    statuses = _statuses(sorted(m for m, r in records.items() if r.purged_at is None))
    held = set(settings.hold_members)
    for member_id, row in records.items():
        status = statuses.get(member_id)
        if member_id in held:
            row.flagged = True
        if status == "suspended" and row.suspended_at is None:
            row.suspended_at = now
        if status == "deleted" and row.deleted_at is None:
            row.deleted_at = now
        elif status in ("active", "suspended"):
            row.deleted_at = None
    db.commit()

    purged = 0
    for member_id, row in records.items():
        if row.deleted_at is None or member_id in held:
            continue
        age = now - _aware(row.deleted_at)
        if row.purged_at is None and age >= timedelta(days=settings.departed_keep_days) and _still_deleted(member_id):
            count = _purge(db, member_id)
            row.purged_at = now
            purged += 1
            log.info("탈퇴한 회원의 문서 %d개를 지웠습니다.", count)
        abuse = row.flagged or row.suspended_at is not None
        if row.purged_at is not None and (not abuse or age >= timedelta(days=settings.abuse_record_days)):
            db.delete(row)
        db.commit()
    return purged


def _run() -> None:
    with SessionLocal() as db:
        sweep(db)


async def loop() -> None:
    await asyncio.sleep(FIRST_AFTER_S)
    while True:
        try:
            await asyncio.to_thread(_run)
        except Exception:  # noqa: BLE001  한 번 실패해도 다음 날 다시 한다
            log.exception("탈퇴 회원 정리 실패")
        await asyncio.sleep(EVERY_S)
