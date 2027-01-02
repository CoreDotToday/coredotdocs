"""코어닷 계정(my.core.today) 연결: 회원이 이용할 수 있는 상태인지 확인하고, 우리 서비스를 썼다고 알린다.

규칙(coredot-account docs/integration.md): 그 서버가 느리거나 죽어도 우리 서비스는 돌아야 한다 — 상태를 읽지 못하면 막지 않는다.
막 가입한 회원은 아직 원장에 없을 수 있다(404) — 역시 막지 않는다. 비밀(EDITOR_ACCOUNT_SECRET)이 없으면 아무것도 하지 않는다.
"""

from __future__ import annotations

import logging
import threading
import time

import httpx

from .config import settings

log = logging.getLogger(__name__)
STATUS_TTL_S = 300.0
RETRY_TTL_S = 30.0  # 읽지 못했을 때 다시 묻기까지
TOUCH_EVERY_S = 3600.0
_MAX_TRACKED = 20_000

_lock = threading.Lock()
_status: dict[str, tuple[bool, float]] = {}  # 회원 → (이용 가능, 이 시각까지 믿는다)
_touched: dict[str, float] = {}


def _request(method: str, path: str, timeout: float) -> httpx.Response:
    return httpx.request(method, settings.account_base.rstrip("/") + path, timeout=timeout, headers={"X-App-Id": settings.account_app_id, "Authorization": f"Bearer {settings.account_secret}"})


def is_active(user_id: str) -> bool:
    if not settings.account_secret:
        return True
    now = time.monotonic()
    with _lock:
        known = _status.get(user_id)
    if known and known[1] > now:
        return known[0]
    active, ttl = (known[0] if known else True), RETRY_TTL_S
    try:
        r = _request("GET", f"/api/v1/members/{user_id}", 2.0)
        if r.status_code == 404:
            active = True
        elif r.status_code == 410:
            active, ttl = False, STATUS_TTL_S
        else:
            r.raise_for_status()
            active, ttl = r.json()["member"]["status"] == "active", STATUS_TTL_S
    except (httpx.HTTPError, ValueError, KeyError, TypeError) as e:
        log.warning("회원 상태를 읽지 못했습니다 (my.core.today): %s", type(e).__name__)
    with _lock:
        if len(_status) > _MAX_TRACKED:
            _status.clear()
        _status[user_id] = (active, time.monotonic() + ttl)
    return active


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
    try:
        _request("POST", f"/api/v1/members/{user_id}/touch", 1.5).raise_for_status()
    except httpx.HTTPError as e:
        log.warning("이용 보고 실패 (my.core.today): %s", type(e).__name__)
