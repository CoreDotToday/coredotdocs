"""누가 부르는가 — 로컬(데스크톱·내 컴퓨터 웹판)과 고객용 서비스(Clerk)를 가르는 한 곳.

- `local`(기본): 로그인이 없다. Principal.user_id는 None이고 모든 문서를 다룬다 (컴퓨터 주인 한 사람).
- `clerk`: 코어닷투데이 공용 Clerk(clerk.core.today)의 세션 토큰을 JWKS로 직접 검증한다. 비밀 키는 쓰지 않는다.
  회원 id는 Clerk userId 그대로다(coredot-account docs/plan.md L1).

DocumentService·search는 서비스 모드에서 소유자 없이 만들면 예외를 낸다(assert_owner) — 로그인 검사를 빠뜨린 새 코드가
남의 문서를 여는 대신 실패하게.
"""

from __future__ import annotations

import logging
import re
import threading
import time
from dataclasses import dataclass
from typing import Any

import httpx
from fastapi import Depends, Header, HTTPException
from sqlalchemy.orm import Session

from . import accounts, limits
from .config import Settings, settings
from .db import get_db
from .models import AiSession
from .services import ai_sessions

log = logging.getLogger(__name__)
_USER_ID = re.compile(r"^user_[A-Za-z0-9]{1,60}$")
JWKS_TTL_S = 3600.0
JWKS_MIN_REFRESH_S = 30.0  # 모르는 kid가 와도 이보다 자주 다시 받지 않는다 (위조 토큰으로 JWKS 요청을 일으키지 못하게)


@dataclass(frozen=True)
class Principal:
    user_id: str | None  # None = 로컬 모드의 컴퓨터 주인


LOCAL = Principal(None)


def service_mode() -> bool:
    return settings.auth_mode == "clerk"


def validate_settings(config: Settings) -> None:
    """서비스 모드 설정이 빠졌으면 열린 채로 뜨지 않고 시작을 거부한다."""
    if config.auth_mode != "clerk":
        return
    problems = []
    if not config.clerk_issuer.startswith("https://"):
        problems.append("EDITOR_CLERK_ISSUER(https 주소)")
    if not config.clerk_authorized_parties:
        problems.append("EDITOR_CLERK_AUTHORIZED_PARTIES(화면 주소 목록)")
    if config.member_email_domains and not config.account_secret:
        problems.append("EDITOR_ACCOUNT_SECRET(EDITOR_MEMBER_EMAIL_DOMAINS로 회원을 가려 받으려면 필요)")
    if config.ai_key_secret:
        if not config.account_secret:
            problems.append("EDITOR_ACCOUNT_SECRET(AI 사용료를 워크스페이스에서 내려면 필요)")
        try:
            from cryptography.fernet import Fernet

            Fernet(config.ai_key_secret.encode())
        except ImportError:
            pass  # 아래에서 service extra를 안내한다
        except ValueError:
            problems.append("EDITOR_AI_KEY_SECRET(Fernet 키 형식이어야 합니다)")
    if problems:
        raise RuntimeError("서비스 모드(EDITOR_AUTH_MODE=clerk)에 필요한 설정이 없습니다: " + ", ".join(problems))
    try:
        import jwt  # noqa: F401
    except ImportError as e:  # 데스크톱 묶음에는 넣지 않는다 (pyproject의 service extra)
        raise RuntimeError("서비스 모드에는 service extra가 필요합니다: uv sync --extra service") from e
    if not config.account_secret:
        log.warning("EDITOR_ACCOUNT_SECRET이 없어 회원 정지·탈퇴 확인과 이용 보고를 하지 않습니다 (my.core.today).")


class Jwks:
    """서명 키 묶음. 1시간 캐시, 모르는 kid면 다시 받되 잦은 요청은 막고, 받지 못하면 가진 것을 계속 쓴다."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._keys: dict[str, dict[str, Any]] = {}
        self._url = ""
        self._fetched = float("-inf")
        self._tried = float("-inf")

    def key(self, kid: str) -> dict[str, Any] | None:
        url = settings.clerk_issuer.rstrip("/") + "/.well-known/jwks.json"
        with self._lock:
            if url != self._url:
                self._url, self._keys, self._fetched, self._tried = url, {}, float("-inf"), float("-inf")
            now = time.monotonic()
            stale = now - self._fetched > JWKS_TTL_S
            if (stale or kid not in self._keys) and now - self._tried > JWKS_MIN_REFRESH_S:
                self._tried = now
                try:
                    self._keys = {k["kid"]: k for k in self._fetch(url) if k.get("kid")}
                    self._fetched = time.monotonic()
                except (httpx.HTTPError, ValueError, KeyError, TypeError) as e:
                    log.warning("Clerk JWKS를 받지 못했습니다: %s", type(e).__name__)
            if not self._keys:
                raise HTTPException(503, "로그인 서버에 연결하지 못했습니다. 잠시 뒤 다시 시도하세요.")
            return self._keys.get(kid)

    def _fetch(self, url: str) -> list[dict[str, Any]]:
        r = httpx.get(url, timeout=5)
        r.raise_for_status()
        return r.json()["keys"]


jwks = Jwks()


def verify_session_token(token: str) -> str:
    """Clerk 세션 토큰 → 회원 id. 서명(RS256)·발급자·만료·azp(우리 화면이 받은 토큰인가)를 모두 본다. 틀리면 401."""
    import jwt

    denied = HTTPException(401, "로그인이 만료되었거나 올바르지 않습니다. 다시 로그인하세요.")
    try:
        kid = jwt.get_unverified_header(token).get("kid")
        if not isinstance(kid, str):
            raise denied
        key = jwks.key(kid)
        if key is None:
            raise denied
        # verify_iat: 서버 시계가 몇 초 늦어도 새 토큰을 거절하지 않는다 (exp·nbf는 본다). aud는 Clerk 세션 토큰에 없다.
        claims = jwt.decode(token, jwt.PyJWK.from_dict(key, algorithm="RS256"), algorithms=["RS256"], issuer=settings.clerk_issuer.rstrip("/"), leeway=5, options={"verify_aud": False, "verify_iat": False, "require": ["exp", "sub", "iss"]})
    except jwt.PyJWTError as e:
        raise denied from e
    sub = claims.get("sub")
    # azp: 같은 Clerk를 쓰는 다른 서비스에서 새어 나온 토큰을 여기서 쓰지 못하게 한다. sts=pending: 로그인 절차가 끝나지 않은 세션.
    if claims.get("azp") not in settings.clerk_authorized_parties or claims.get("sts") == "pending" or not isinstance(sub, str) or not _USER_ID.match(sub):
        raise denied
    return sub


def too_many(e: limits.RateLimited) -> HTTPException:
    return HTTPException(429, {"message": str(e), "code": "RATE_LIMITED"}, headers={"Retry-After": str(e.retry_after)})


def _admit(user_id: str) -> None:
    """신원이 확인된 회원을 들여보낼지: 요청 수, 정지·탈퇴."""
    try:
        limits.hit(user_id, "request")
    except limits.RateLimited as e:
        raise too_many(e) from e
    access = accounts.access(user_id)
    if access == "closed":
        raise HTTPException(403, {"message": "아직 공개하지 않은 서비스입니다. 지금은 내부 시험 중입니다.", "code": "NOT_OPEN"})
    if access != "ok":
        raise HTTPException(403, "이용이 정지되었거나 탈퇴한 계정입니다.")


def current_user(authorization: str | None = Header(default=None)) -> Principal:
    """화면의 요청. 서비스 모드에서는 로그인한 회원, 로컬 모드에서는 컴퓨터 주인."""
    if not service_mode():
        return LOCAL
    scheme, _, token = (authorization or "").partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        raise HTTPException(401, "로그인이 필요합니다.")
    user_id = verify_session_token(token.strip())
    _admit(user_id)
    accounts.touch(user_id)
    return Principal(user_id)


@dataclass(frozen=True)
class ToolCaller:
    owner: str | None
    session: AiSession | None  # 외부 AI 앱의 토큰. 없으면 화면의 사용자


def tool_caller(authorization: str | None = Header(default=None), x_ai_token: str | None = Header(default=None), db: Session = Depends(get_db)) -> ToolCaller:
    """도구 호출: 외부 AI 앱의 토큰(X-AI-Token)이거나 화면의 사용자."""
    if x_ai_token:
        session = ai_sessions.authenticate(db, x_ai_token)
        if session is None or (service_mode() and session.owner_id is None):
            raise HTTPException(401, "AI 세션 토큰이 올바르지 않습니다.")
        if service_mode():
            _admit(session.owner_id)  # type: ignore[arg-type]
            return ToolCaller(session.owner_id, session)
        return ToolCaller(None, session)
    if service_mode():
        return ToolCaller(current_user(authorization).user_id, None)
    if not settings.allow_anonymous_tools:
        raise HTTPException(401, "AI 세션 토큰(X-AI-Token)이 필요합니다.")
    return ToolCaller(None, None)
