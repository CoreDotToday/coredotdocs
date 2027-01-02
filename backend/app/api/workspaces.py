"""AI 사용료를 낼 워크스페이스 고르기·연결하기 (app/workspaces.py)."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, Header, HTTPException
from sqlalchemy.orm import Session

from .. import workspaces
from ..auth import Principal, current_user
from ..config import settings
from ..db import get_db

router = APIRouter(prefix="/api/ai/workspaces", tags=["workspaces"])


def _member(user: Principal = Depends(current_user)) -> str:
    if not workspaces.enabled() or user.user_id is None:
        raise HTTPException(404, "이 서버에서는 워크스페이스를 쓰지 않습니다.")
    return user.user_id


@router.get("")
def list_workspaces(user: Principal = Depends(current_user)) -> dict[str, Any]:
    if not workspaces.enabled() or user.user_id is None:
        return {"enabled": False, "items": [], "selected": None, "account_url": ""}
    return {"enabled": True, **workspaces.list_for(user.user_id), "account_url": settings.account_base.rstrip("/")}


@router.get("/{workspace_id}")
def workspace_status(workspace_id: str, db: Session = Depends(get_db), user_id: str = Depends(_member)) -> dict[str, Any]:
    return workspaces.status(db, user_id, workspace_id)


@router.put("/{workspace_id}/selected")
def select_workspace(workspace_id: str, user_id: str = Depends(_member)) -> dict[str, Any]:
    workspaces.remember(user_id, workspace_id)
    return {"ok": True}


@router.post("/{workspace_id}/connect")
def connect_workspace(workspace_id: str, db: Session = Depends(get_db), user_id: str = Depends(_member), authorization: str = Header()) -> dict[str, Any]:
    workspaces.connect(db, user_id, workspace_id, authorization)
    return workspaces.status(db, user_id, workspace_id)
