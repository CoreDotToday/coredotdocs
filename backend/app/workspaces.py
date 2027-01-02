"""AI 사용료를 고객의 워크스페이스 크레딧에서 낸다 (서비스 모드, EDITOR_AI_KEY_SECRET이 있을 때).

돈은 우리를 거치지 않는다. 워크스페이스의 소유자·관리자가 한 번 연결하면 그 워크스페이스의 크레딧에서만 빠지는
AI 전용 키를 게이트웨이가 발급하고, 우리는 그 키를 암호화해 두었다가 구성원의 채팅에 쓴다. 차감은 게이트웨이가 원가 그대로 한다.

연결의 원본은 my.core.today의 org-links다: 거기서 끊으면 여기 키가 남아 있어도 다음 채팅부터 쓰지 않는다.
(coredot-account docs/integration.md 5·6장, 같은 방식의 앞선 예: Fund)
"""

from __future__ import annotations

import re
import threading
import time
from typing import Any
from urllib.parse import quote

import httpx
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from . import accounts
from .config import settings
from .llm.gateway import GatewayError, check_key
from .models import AiConnection

ROLES = {"owner": "소유자", "admin": "관리자", "billing": "결제 담당", "member": "구성원"}
CAN_CONNECT = {"owner", "admin"}
ROLE_TTL_S = 60.0
_ORG_ID = re.compile(r"^org_[A-Za-z0-9]{1,60}$")
_connecting = threading.Lock()  # 두 사람이 함께 눌러도 키를 하나만 만든다 (백엔드는 프로세스 하나)
_lock = threading.Lock()
_roles: dict[tuple[str, str], tuple[str, float]] = {}


def enabled() -> bool:
    return settings.auth_mode == "clerk" and bool(settings.ai_key_secret and settings.account_secret)


def _fernet():
    from cryptography.fernet import Fernet  # service extra에만 있다

    return Fernet((settings.ai_key_secret or "").encode())


def _error(status: int, message: str, code: str) -> HTTPException:
    return HTTPException(status, {"message": message, "code": code})


def _account(method: str, path: str, body: dict[str, Any] | None = None) -> dict[str, Any] | None:
    """my.core.today 호출. 404·410은 None. 읽지 못하면 503 — 돈이 걸린 판단이라 모르면 멈춘다."""
    try:
        r = accounts._request(method, "/api/v1/" + path, 8.0, **({"body": body} if body is not None else {}))
        if r.status_code in (404, 410):
            return None
        if r.status_code == 403:
            raise _error(403, "워크스페이스의 소유자나 관리자만 할 수 있습니다.", "WORKSPACE_FORBIDDEN")
        if r.status_code == 409:
            raise _error(409, "다른 워크스페이스에 이미 연결되어 있습니다.", "WORKSPACE_LINKED_ELSEWHERE")
        r.raise_for_status()
        return r.json()
    except (httpx.HTTPError, ValueError) as e:
        raise _error(503, "코어닷 계정 서버에 연결하지 못했습니다. 잠시 뒤 다시 시도하세요.", "ACCOUNT_UNAVAILABLE") from e


def _gateway(method: str, path: str, bearer: str, body: dict[str, Any] | None = None) -> Any:
    """회원 자신의 로그인으로 게이트웨이의 팀·키 API를 부른다. 권한은 게이트웨이가 다시 본다."""
    try:
        r = httpx.request(method, settings.cdt_api_base.rstrip("/") + "/v1" + path, json=body, timeout=20, headers={"Authorization": bearer, "X-App-Id": settings.account_app_id})
        if r.status_code in (401, 403):
            raise _error(403, "AI를 연결할 권한이 없습니다. 워크스페이스의 소유자나 관리자가 연결해야 합니다.", "WORKSPACE_FORBIDDEN")
        r.raise_for_status()
        return r.json()
    except (httpx.HTTPError, ValueError) as e:
        raise _error(503, "AI 서버에 연결하지 못했습니다. 잠시 뒤 다시 시도하세요.", "GATEWAY_UNAVAILABLE") from e


def list_for(user_id: str) -> dict[str, Any]:
    """회원이 속한 워크스페이스. 개인 공간은 빼고 준다 — 개인 크레딧으로는 업무용 서비스의 요금을 낼 수 없다."""
    data = _account("GET", f"members/{quote(user_id, safe='')}/workspaces") or {}
    items = [
        {"id": w["id"], "name": w["name"], "role": w.get("role"), "role_label": ROLES.get(w.get("role"), "구성원"), "can_connect": w.get("role") in CAN_CONNECT, "can_top_up": bool(w.get("canTopUp"))}
        for w in data.get("items", [])
        if w.get("kind") == "business"
    ]
    last = data.get("last") or {}
    ids = [w["id"] for w in items]
    selected = next((x for x in (last.get("app"), last.get("anyApp")) if x in ids), ids[0] if ids else None)
    return {"items": items, "selected": selected}


def role_of(user_id: str, workspace_id: str) -> str:
    """구성원이 아니면 403. 잠깐(1분) 기억한다."""
    if not _ORG_ID.match(workspace_id):
        raise _error(422, "워크스페이스를 고르세요.", "WORKSPACE_REQUIRED")
    key, now = (user_id, workspace_id), time.monotonic()
    with _lock:
        known = _roles.get(key)
    if known and known[1] > now:
        return known[0]
    data = _account("GET", f"orgs/{workspace_id}?member={quote(user_id, safe='')}") or {}
    role = (data.get("member") or {}).get("role")
    if role not in ROLES:
        raise _error(403, "이 워크스페이스의 구성원이 아닙니다.", "WORKSPACE_FORBIDDEN")
    with _lock:
        if len(_roles) > 20_000:
            _roles.clear()
        _roles[key] = (role, now + ROLE_TTL_S)
    return role


def status(db: Session, user_id: str, workspace_id: str) -> dict[str, Any]:
    """연결되어 있는지와 남은 크레딧. credits가 null이면 0이 아니라 '지금 읽지 못함'이다."""
    role_of(user_id, workspace_id)
    connected = _stored(db, workspace_id) is not None
    balance = _account("GET", f"org-links/{workspace_id}/balance") if connected else None
    if not balance:
        return {"connected": False, "credits": None, "blocked": False}
    return {"connected": (balance.get("org") or {}).get("id") == workspace_id, "credits": balance.get("credits"), "blocked": bool(balance.get("blocked"))}


def remember(user_id: str, workspace_id: str) -> None:
    role_of(user_id, workspace_id)
    _account("PUT", f"members/{quote(user_id, safe='')}/workspace", {"workspace": workspace_id})


def _stored(db: Session, workspace_id: str) -> AiConnection | None:
    return db.scalar(select(AiConnection).where(AiConnection.workspace_id == workspace_id))


def _decrypt(row: AiConnection) -> str:
    from cryptography.fernet import InvalidToken

    try:
        return _fernet().decrypt(row.key_cipher.encode()).decode()
    except InvalidToken as e:  # EDITOR_AI_KEY_SECRET이 바뀌었다: 다시 연결하면 새 키를 받는다
        raise _error(409, "AI 연결을 다시 해야 합니다. 워크스페이스의 소유자나 관리자가 다시 연결하세요.", "AI_NOT_CONNECTED") from e


def connect(db: Session, user_id: str, workspace_id: str, bearer: str) -> None:
    """소유자·관리자가 연결한다. 쓸 수 있는 키가 이미 있으면 다시 만들지 않는다."""
    with _lock:
        _roles.pop((user_id, workspace_id), None)  # 방금 바뀐 권한으로 판단한다
    if role_of(user_id, workspace_id) not in CAN_CONNECT:
        raise _error(403, "워크스페이스의 소유자나 관리자가 연결해야 합니다.", "WORKSPACE_FORBIDDEN")
    teams = [t for t in _gateway("GET", "/teams", bearer) if t.get("account_org_id") == workspace_id and t.get("account_roster") and not t.get("reseller_mode")]
    if len(teams) != 1:
        raise _error(409, "이 워크스페이스는 아직 크레딧을 쓸 준비가 되지 않았습니다. my.core.today에서 먼저 준비하세요.", "WORKSPACE_NOT_READY")
    team_id = teams[0]["team_id"]
    with _connecting:
        row = _stored(db, workspace_id)
        if row is None or row.team_id != team_id or not _usable(row):
            made = _gateway("POST", f"/api-keys?team_id={quote(team_id, safe='')}", bearer, {"name": f"코어닷독스 · {workspace_id}", "security": {"scopes": ["@llm"]}, "fallback_override": "never"})
            if made.get("team_id") != team_id or not made.get("api_key"):
                raise _error(503, "AI 연결 응답을 확인하지 못했습니다. 잠시 뒤 다시 시도하세요.", "GATEWAY_UNAVAILABLE")
            row = row or AiConnection(workspace_id=workspace_id)
            row.team_id, row.key_uid, row.key_cipher = team_id, made["uid"], _fernet().encrypt(made["api_key"].encode()).decode()
            db.add(row)
            db.commit()  # 잇기가 실패해도 키를 잃지 않는다: 다시 누르면 이 키를 쓴다
    if _account("PUT", f"org-links/{workspace_id}", {"orgId": workspace_id, "memberId": user_id, "label": "코어닷독스 AI"}) is None:
        raise _error(404, "워크스페이스를 찾지 못했습니다.", "WORKSPACE_FORBIDDEN")


def _usable(row: AiConnection) -> bool:
    """콘솔에서 지운 키면 새로 만든다. 게이트웨이가 답하지 못한 것은 키 잘못이 아니다."""
    try:
        return check_key(_decrypt(row))
    except HTTPException:
        return False
    except GatewayError:
        return True


def key_for(db: Session, user_id: str, workspace_id: str) -> str:
    """채팅에 쓸 키. 부를 때마다 구성원인지와 연결이 살아 있는지를 확인한다."""
    role = role_of(user_id, workspace_id)
    row = _stored(db, workspace_id)
    link = _account("GET", f"org-links/{workspace_id}") if row else None
    if row is None or not link or (link.get("org") or {}).get("id") != workspace_id:
        who = "아래에서 연결하세요." if role in CAN_CONNECT else "워크스페이스의 소유자나 관리자에게 연결을 부탁하세요."
        raise _error(409, f"이 워크스페이스에는 AI가 연결되어 있지 않습니다. {who}", "AI_NOT_CONNECTED")
    return _decrypt(row)


def drop_dead_key(db: Session, workspace_id: str) -> bool:
    """게이트웨이가 키를 거절했다. 정말 없어진 키면 지워 화면에 '연결하기'가 다시 나오게 한다 (모델 공급자의 401일 수도 있다)."""
    row = _stored(db, workspace_id)
    if row is not None and _usable(row):
        return False
    if row is not None:
        db.delete(row)
        db.commit()
    return True


def any_key(db: Session, user_id: str, workspace_id: str) -> str | None:
    """모델 단가표를 읽을 키 (요금이 들지 않는다)."""
    role_of(user_id, workspace_id)
    row = _stored(db, workspace_id)
    return _decrypt(row) if row else None
