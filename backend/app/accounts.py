"""코어닷 계정(my.core.today) 연결: 회원이 이용할 수 있는 상태인지 확인하고, 우리 서비스를 썼다고 알린다.

규칙(coredot-account docs/integration.md): 그 서버가 느리거나 죽어도 우리 서비스는 돌아야 한다 — 상태를 읽지 못하면 막지 않는다.
막 가입한 회원은 아직 원장에 없을 수 있다(404) — 역시 막지 않는다. 비밀(EDITOR_ACCOUNT_SECRET)이 없으면 아무것도 하지 않는다.
"""

from __future__ import annotations

import logging
import threading
import time
from typing import Any, Literal

import httpx

from .config import settings

log = logging.getLogger(__name__)
Access = Literal["ok", "blocked", "closed"]
STATUS_TTL_S = 300.0
RETRY_TTL_S = 30.0  # 읽지 못했을 때 다시 묻기까지
TOUCH_EVERY_S = 3600.0
_MAX_TRACKED = 20_000

_lock = threading.Lock()
_status: dict[str, tuple[Access, float]] = {}  # 회원 → (판정, 이 시각까지 믿는다)
_touched: dict[str, float] = {}


def _request(method: str, path: str, timeout: float, body: dict[str, Any] | None = None) -> httpx.Response:
    return httpx.request(method, settings.account_base.rstrip("/") + path, timeout=timeout, json=body, headers={"X-App-Id": settings.account_app_id, "Authorization": f"Bearer {settings.account_secret}"})


def access(user_id: str) -> Access:
    """ok: 이용 가능 · blocked: 정지·탈퇴 · closed: 아직 열지 않은 서비스(EDITOR_MEMBER_EMAIL_DOMAINS)의 바깥 회원.

    회원을 가려 받는 동안에는 거꾸로 모르면 막는다: 누구인지 읽지 못한 회원을 들이면 가리는 뜻이 없다.
    """
    if not settings.account_secret:
        return "ok"
    now = time.monotonic()
    with _lock:
        known = _status.get(user_id)
    if known and known[1] > now:
        return known[0]
    unknown: Access = "closed" if settings.member_email_domains else "ok"
    result, ttl = (known[0] if known else unknown), RETRY_TTL_S
    try:
        r = _request("GET", f"/api/v1/members/{user_id}", 2.0)
        if r.status_code == 404:
            result = unknown
        elif r.status_code == 410:
            result, ttl = "blocked", STATUS_TTL_S
        else:
            r.raise_for_status()
            result, ttl = _judge(r.json()["member"]), STATUS_TTL_S
    except (httpx.HTTPError, ValueError, KeyError, TypeError) as e:
        log.warning("회원 상태를 읽지 못했습니다 (my.core.today): %s", type(e).__name__)
    with _lock:
        if len(_status) > _MAX_TRACKED:
            _status.clear()
        _status[user_id] = (result, time.monotonic() + ttl)
    return result


def _judge(member: dict[str, Any]) -> Access:
    if member["status"] != "active":
        return "blocked"
    if settings.member_email_domains:
        _, at, domain = str(member.get("email") or "").lower().rpartition("@")
        if member.get("emailVerified") is not True or not at or domain not in {d.lower() for d in settings.member_email_domains}:
            return "closed"
    return "ok"


def touch(user_id: str) -> None:
    """이용 보고. 회원당 한 시간에 한 번, 기다리지 않는다."""
    if not settings.account_secret:
        return
    now = time.monotonic()
    with _lock:
        if now - _touched.get(user_id, float("-inf")) < TOUCH_EVERY_S:
            return
        if len(_touched) > _MAX_TRACKED:
            _touched.clear()
        _touched[user_id] = now
    threading.Thread(target=_send_touch, args=(user_id,), daemon=True).start()


def _send_touch(user_id: str) -> None:
    from .db import SessionLocal
    from .services import departed

    try:
        with SessionLocal() as db:
            departed.seen(db, user_id)
    except Exception as e:  # noqa: BLE001  기록이 안 되어도 이용은 막지 않는다
        log.warning("이용 시각을 적지 못했습니다: %s", type(e).__name__)
    try:
        _request("POST", f"/api/v1/members/{user_id}/touch", 1.5).raise_for_status()
    except httpx.HTTPError as e:
        log.warning("이용 보고 실패 (my.core.today): %s", type(e).__name__)
