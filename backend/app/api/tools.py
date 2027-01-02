from __future__ import annotations

import uuid
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..auth import Principal, ToolCaller, current_user, tool_caller
from ..db import get_db
from ..models import AiSession, now
from ..services.ai_sessions import create_session
from ..services.search import search
from ..tools import registry
from ..tools.runner import run_tool

router = APIRouter(prefix="/api", tags=["tools"])


@router.get("/tools")
def list_tools():
    return {"tools": registry.TOOLS}


class ToolCallBody(BaseModel):
    arguments: dict[str, Any] | None = None


@router.post("/tools/{name}")
def call_tool(name: str, body: ToolCallBody, db: Session = Depends(get_db), caller: ToolCaller = Depends(tool_caller)):
    actor = "ai" if caller.session else "user"
    return run_tool(db, name, body.arguments or {}, caller.session, actor, owner=caller.owner).as_mcp()


@router.get("/search")
def search_api(q: str = Query(min_length=1, max_length=500), document_id: uuid.UUID | None = None, limit: int = Query(50, ge=1, le=200), db: Session = Depends(get_db), user: Principal = Depends(current_user)):
    hits, truncated = search(db, q, [document_id] if document_id else None, limit=limit, owner=user.user_id)
    return {"hits": [h.__dict__ for h in hits], "truncated": truncated}


class SessionBody(BaseModel):
    name: str = "AI"
    document_ids: list[uuid.UUID] | None = None


@router.post("/ai/sessions", status_code=201)
def new_session(body: SessionBody, db: Session = Depends(get_db), user: Principal = Depends(current_user)):
    session, token = create_session(db, body.name, body.document_ids, owner=user.user_id)
    return {"id": str(session.id), "name": session.name, "token": token, "note": "토큰은 지금 한 번만 보입니다."}


def _my_sessions(user: Principal):
    stmt = select(AiSession).where(AiSession.revoked_at.is_(None))
    return stmt if user.user_id is None else stmt.where(AiSession.owner_id == user.user_id)


@router.get("/ai/sessions")
def list_sessions(db: Session = Depends(get_db), user: Principal = Depends(current_user)):
    rows = db.scalars(_my_sessions(user).order_by(AiSession.created_at.desc())).all()
    return [{"id": str(s.id), "name": s.name, "document_ids": s.document_ids, "created_at": s.created_at.isoformat()} for s in rows]


@router.delete("/ai/sessions/{session_id}")
def revoke_session(session_id: uuid.UUID, db: Session = Depends(get_db), user: Principal = Depends(current_user)):
    session = db.scalar(_my_sessions(user).where(AiSession.id == session_id))
    if session is None:
        raise HTTPException(404, "토큰을 찾지 못했습니다.")
    session.revoked_at = now()
    db.commit()
    return {"ok": True}
