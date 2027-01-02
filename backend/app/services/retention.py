"""오래된 리비전 정리 (서비스 모드에서만). 데스크톱·로컬 웹판의 리비전은 지우지 않는다.

고칠 때마다 파일 전체가 리비전으로 쌓인다. 최근 N일은 모두 두고, 그보다 오래된 것은 하루에 마지막 하나만 남긴다(한국 시간).
맨 처음 올린 파일(가장 앞 리비전)과 지금 내용(머리)은 언제나 남긴다. 번호는 다시 매기지 않으므로 중간이 빈다 —
DocumentService.undo가 번호 계산 대신 남아 있는 리비전을 따라간다.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone

from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from ..config import settings
from ..db import SessionLocal
from ..models import Document, Revision

log = logging.getLogger(__name__)
KST = timezone(timedelta(hours=9))
EVERY_S = 24 * 3600.0
FIRST_AFTER_S = 60.0  # 뜨자마자 DB를 훑지 않는다
_CHUNK = 500


def _day(at: datetime):
    """SQLite는 시간대 없이 돌려준다 (저장은 UTC)."""
    return (at if at.tzinfo else at.replace(tzinfo=timezone.utc)).astimezone(KST).date()


def prune_revisions(db: Session, keep_days: int, now: datetime | None = None) -> int:
    """지운 리비전 수. 파일 내용은 읽지 않는다. 문서마다 커밋해 오래 잠그지 않는다."""
    if keep_days <= 0:
        return 0
    cutoff = (now or datetime.now(timezone.utc)) - timedelta(days=keep_days)
    documents = db.scalars(select(Revision.document_id).where(Revision.created_at < cutoff).group_by(Revision.document_id).having(func.count() > 1)).all()
    removed = 0
    for document_id in documents:
        rows = db.execute(select(Revision.id, Revision.created_at).where(Revision.document_id == document_id, Revision.created_at < cutoff).order_by(Revision.seq)).all()
        keep = {rows[0].id, *{_day(r.created_at): r.id for r in rows}.values()}
        drop = [r.id for r in rows if r.id not in keep]
        for i in range(0, len(drop), _CHUNK):
            head = select(Document.head_revision_id).where(Document.id == document_id).scalar_subquery()
            removed += db.execute(delete(Revision).where(Revision.id.in_(drop[i : i + _CHUNK]), Revision.id != head).execution_options(synchronize_session=False)).rowcount
        db.commit()
    return removed


def _run() -> None:
    with SessionLocal() as db:
        removed = prune_revisions(db, settings.revision_keep_days)
    if removed:
        log.info("오래된 리비전 %d개를 정리했습니다.", removed)


async def loop() -> None:
    await asyncio.sleep(FIRST_AFTER_S)
    while True:
        try:
            await asyncio.to_thread(_run)
        except Exception:  # noqa: BLE001  한 번 실패해도 다음 날 다시 한다
            log.exception("리비전 정리 실패")
        await asyncio.sleep(EVERY_S)
