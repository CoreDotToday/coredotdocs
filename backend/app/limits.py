"""회원당 요청 수 제한 (서비스 모드). 로컬 모드에는 없다 — user_id가 None이면 세지 않는다.

토큰 버킷: 1분치를 모아 둘 수 있고 초당 한도/60씩 다시 찬다. 백엔드가 프로세스 하나라 메모리에 둔다(docs/05-service.md).
로그인하지 않은 요청은 여기서 세지 않는다 — 앞단 프록시의 몫이다.
"""

from __future__ import annotations

import math
import threading
import time

from .config import settings

_MAX_TRACKED = 20_000
_lock = threading.Lock()
_buckets: dict[tuple[str, str], tuple[float, float]] = {}  # (회원, 종류) → (남은 수, 마지막 시각)
_chats: dict[str, int] = {}


class RateLimited(Exception):
    def __init__(self, message: str, retry_after: int = 1):
        super().__init__(message)
        self.retry_after = retry_after


def _per_minute(kind: str) -> int:
    return {"request": settings.user_requests_per_minute, "create": settings.user_creates_per_minute, "chat": settings.user_chats_per_minute}[kind]


def hit(user_id: str | None, kind: str) -> None:
    """한 번 쓴다. 남은 것이 없으면 RateLimited."""
    limit = _per_minute(kind)
    if user_id is None or not limit:
        return
    now = time.monotonic()
    with _lock:
        if len(_buckets) > _MAX_TRACKED:  # 1분 넘게 쉰 것은 가득 찬 것과 같다
            for key in [k for k, (_, at) in _buckets.items() if now - at > 60]:
                del _buckets[key]
        left, at = _buckets.get((user_id, kind), (float(limit), now))
        left = min(float(limit), left + (now - at) * limit / 60)
        allowed = left >= 1
        _buckets[(user_id, kind)] = (left - 1 if allowed else left, now)
    if not allowed:
        wait = max(1, math.ceil((1 - left) * 60 / limit))
        raise RateLimited(f"요청이 너무 잦습니다. {wait}초 뒤에 다시 시도하세요.", wait)


def start_chat(user_id: str | None) -> None:
    """AI 채팅 하나를 시작한다. 답하는 동안 서버 스레드를 하나씩 쓰므로 동시에 여는 수도 막는다. 끝나면 반드시 end_chat."""
    hit(user_id, "chat")
    if user_id is None or not settings.user_concurrent_chats:
        return
    with _lock:
        if _chats.get(user_id, 0) >= settings.user_concurrent_chats:
            raise RateLimited(f"AI 채팅은 한 번에 {settings.user_concurrent_chats}개까지 돌릴 수 있습니다. 앞의 답이 끝난 뒤 다시 보내세요.", 5)
        _chats[user_id] = _chats.get(user_id, 0) + 1


def end_chat(user_id: str | None) -> None:
    if user_id is None:
        return
    with _lock:
        left = _chats.get(user_id, 0) - 1
        if left > 0:
            _chats[user_id] = left
        else:
            _chats.pop(user_id, None)


def reset() -> None:
    """시험용."""
    with _lock:
        _buckets.clear()
        _chats.clear()
