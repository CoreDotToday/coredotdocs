"""고객용 서비스(EDITOR_AUTH_MODE=clerk): 토큰 검증, 회원 사이의 벽, 한도, 회원 상태.

Clerk에는 닿지 않는다 — 시험용 RSA 키로 서명하고 JWKS 받기만 바꿔 끼운다. 검증 코드는 실제 것이다.
"""

from __future__ import annotations

import json
import time
import uuid

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa

from app import accounts, auth
from app.config import Settings, settings
from tests.test_api import client  # noqa: F401

ISSUER = "https://clerk.test.invalid"
WEB = "https://docs.test.invalid"
KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
OTHER_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
PNG = bytes.fromhex("89504e470d0a1a0a0000000d4948445200000002000000020802000000fdd49a73000000104944415478da63fccf0002004c60920100000d1d0103aaf1ef7c0000000049454e44ae426082")


def public_jwk(key, kid="k1"):
    return {**json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key())), "kid": kid, "alg": "RS256", "use": "sig"}


def token(user="user_alice", *, key=KEY, kid="k1", alg="RS256", drop=(), **claims):
    now = int(time.time())
    body = {"sub": user, "iss": ISSUER, "azp": WEB, "iat": now, "nbf": now - 5, "exp": now + 60, **claims}
    return jwt.encode({k: v for k, v in body.items() if k not in drop}, key, algorithm=alg, headers={"kid": kid})


def login(user="user_alice"):
    return {"Authorization": f"Bearer {token(user)}"}


@pytest.fixture
def service(client, monkeypatch):  # noqa: F811
    monkeypatch.setattr(settings, "auth_mode", "clerk")
    monkeypatch.setattr(settings, "clerk_issuer", ISSUER)
    monkeypatch.setattr(settings, "clerk_authorized_parties", [WEB])
    monkeypatch.setattr(settings, "account_secret", None)
    fetches = []
    store = auth.Jwks()
    monkeypatch.setattr(store, "_fetch", lambda url: fetches.append(url) or [public_jwk(KEY)])
    monkeypatch.setattr(auth, "jwks", store)
    client.jwks_fetches = fetches
    return client


@pytest.fixture
def alice_doc(service, sample_hwpx):
    r = service.post("/api/documents", files={"file": ("비밀.hwpx", sample_hwpx, "application/hwp+zip")}, headers=login())
    assert r.status_code == 201, r.text
    return r.json()["id"]


def call_tool(c, name, arguments, headers):
    r = c.post(f"/api/tools/{name}", json={"arguments": arguments}, headers=headers)
    assert r.status_code == 200, r.text
    return r.json()["content"][0]["text"], r.json().get("isError", False)


# 토큰 검증 --------------------------------------------------------------------


def test_every_route_needs_login_except_the_listed_ones(service):
    """새 경로를 더하면 여기서 걸린다: 로그인 없이 열리는 경로는 이 목록뿐이다."""
    open_routes = {("GET", "/api/health"), ("GET", "/api/tools")}  # 상태 확인, 도구 이름·설명(문서와 무관)
    from app.main import app

    schema = app.openapi()
    seen = 0
    for path, methods in schema["paths"].items():
        for method in methods:
            if (method.upper(), path) in open_routes:
                continue
            url = path.replace("{name}", "list_documents")
            while "{" in url:
                url = url[: url.index("{")] + str(uuid.uuid4()) + url[url.index("}") + 1 :]
            r = service.request(method.upper(), url)
            assert r.status_code == 401, f"{method.upper()} {path} → {r.status_code}"
            seen += 1
    assert seen >= 25


@pytest.mark.parametrize(
    "bad",
    [
        pytest.param(lambda: token(key=OTHER_KEY), id="다른 키로 서명"),
        pytest.param(lambda: token(iss="https://evil.invalid"), id="다른 발급자"),
        pytest.param(lambda: token(exp=int(time.time()) - 60), id="만료"),
        pytest.param(lambda: token(azp="https://chat.core.today"), id="다른 서비스의 토큰"),
        pytest.param(lambda: token(drop=("azp",)), id="azp 없음"),
        pytest.param(lambda: token(drop=("exp",)), id="exp 없음"),
        pytest.param(lambda: token(sts="pending"), id="끝나지 않은 로그인"),
        pytest.param(lambda: token("org_1"), id="회원 id가 아님"),
        pytest.param(lambda: token(kid="unknown"), id="모르는 kid"),
        pytest.param(lambda: jwt.encode({"sub": "user_alice", "iss": ISSUER, "azp": WEB, "exp": int(time.time()) + 60}, "x" * 32, algorithm="HS256", headers={"kid": "k1"}), id="HS256"),
        pytest.param(lambda: "not-a-token", id="토큰 아님"),
    ],
)
def test_bad_tokens_are_rejected(service, bad):
    assert service.get("/api/documents", headers={"Authorization": f"Bearer {bad()}"}).status_code == 401


def test_unknown_kids_do_not_hammer_the_login_server(service):
    for i in range(10):
        service.get("/api/documents", headers={"Authorization": f"Bearer {token(kid=f'x{i}')}"})
    assert len(service.jwks_fetches) == 1
    assert service.get("/api/documents", headers=login()).status_code == 200


def test_login_server_down_is_503_not_open(service, monkeypatch):
    def down(url):
        raise ValueError("down")

    store = auth.Jwks()
    monkeypatch.setattr(store, "_fetch", down)
    monkeypatch.setattr(auth, "jwks", store)
    assert service.get("/api/documents", headers=login()).status_code == 503


# 회원 사이의 벽 ------------------------------------------------------------------


def test_list_and_search_show_only_my_documents(service, alice_doc):
    assert [d["id"] for d in service.get("/api/documents", headers=login()).json()] == [alice_doc]
    assert service.get("/api/documents", headers=login("user_bob")).json() == []
    assert service.get("/api/search", params={"q": "hello"}, headers=login()).json()["hits"]
    for params in ({"q": "hello"}, {"q": "hello", "document_id": alice_doc}):
        assert service.get("/api/search", params=params, headers=login("user_bob")).json()["hits"] == []


def test_other_members_get_404_on_every_document_route(service, alice_doc, sample_hwpx):
    bob = login("user_bob")
    sid = service.post(f"/api/documents/{alice_doc}/live", json={"client": "a"}, headers=login()).json()["session_id"]
    d, hwpx = f"/api/documents/{alice_doc}", ("a.hwpx", sample_hwpx, "application/hwp+zip")
    calls = [
        ("GET", d, {}),
        ("DELETE", d, {}),
        ("PATCH", d, {"json": {"title": "x"}}),
        *[("GET", f"{d}/{p}", {}) for p in ("read", "blocks", "page-setup", "download", "revisions", "images", "events")],
        ("POST", f"{d}/revisions", {"files": {"file": hwpx}}),
        ("POST", f"{d}/layout", {"json": {"pages": 1, "revision_seq": 1}}),
        ("POST", f"{d}/undo", {"json": {}}),
        ("POST", f"{d}/images", {"files": {"file": ("a.png", PNG, "image/png")}}),
        ("POST", f"{d}/live", {"json": {}}),
        ("GET", f"{d}/live/status", {}),
        ("GET", f"{d}/live/{sid}/next", {"params": {"wait": 0}}),
        ("POST", f"{d}/live/{sid}/heartbeat", {}),
        ("POST", f"{d}/live/{sid}/results/x", {"data": {"result": "{}"}}),
        ("DELETE", f"{d}/live/{sid}", {}),
        ("GET", f"/api/ai/chat/{alice_doc}/history", {}),
        ("DELETE", f"/api/ai/chat/{alice_doc}/history", {}),
    ]
    from app.main import app

    documented = sum(len(m) for p, m in app.openapi()["paths"].items() if "{document_id}" in p)
    assert len(calls) == documented, "문서 경로가 늘었으면 위 목록에도 더한다"
    for method, url, kw in calls:
        assert service.request(method, url, headers=bob, **kw).status_code == 404, f"{method} {url}"
    assert service.get(d, headers=login()).json()["revision_seq"] == 1  # 그대로 남아 있다
    service.delete(f"{d}/live/{sid}", headers=login())


def test_tools_and_ai_tokens_stay_inside_the_member(service, alice_doc):
    from app.services.events import bus

    bob = login("user_bob")
    heard: list[dict] = []
    bus.add_sync_listener(heard.append)
    try:
        for headers in (bob, {"X-AI-Token": service.post("/api/ai/sessions", json={"document_ids": [alice_doc]}, headers=bob).json()["token"]}, {"X-AI-Token": service.post("/api/ai/sessions", json={}, headers=bob).json()["token"]}):
            assert alice_doc not in call_tool(service, "list_documents", {}, headers)[0]
            assert "찾지 못했습니다" in call_tool(service, "find_text", {"query": "hello"}, headers)[0]
            for name, args in (("read_document", {}), ("replace_text", {"find": "hello", "replace": "x"}), ("undo_last_edit", {})):
                text, err = call_tool(service, name, {"document_id": alice_doc, **args}, headers)
                assert err and "TARGET_NOT_FOUND" in text, text
        assert [e for e in heard if e["document_id"] == alice_doc] == []  # 주인의 화면에 알림도 가지 않는다
    finally:
        bus._sync_listeners.clear()
    mine = {"X-AI-Token": service.post("/api/ai/sessions", json={}, headers=login()).json()["token"]}
    assert alice_doc in call_tool(service, "list_documents", {}, mine)[0]


def test_ai_token_can_be_listed_and_revoked_only_by_its_owner(service, alice_doc):
    made = service.post("/api/ai/sessions", json={"name": "내 앱"}, headers=login()).json()
    url = f"/api/ai/sessions/{made['id']}"
    assert made["id"] not in [s["id"] for s in service.get("/api/ai/sessions", headers=login("user_bob")).json()]
    assert service.delete(url, headers=login("user_bob")).status_code == 404
    assert "token" not in next(s for s in service.get("/api/ai/sessions", headers=login()).json() if s["id"] == made["id"])
    assert service.delete(url, headers=login()).status_code == 200
    assert service.post("/api/tools/list_documents", json={}, headers={"X-AI-Token": made["token"]}).status_code == 401


def test_token_made_without_an_owner_is_useless_in_service_mode(service, monkeypatch):
    monkeypatch.setattr(settings, "auth_mode", "local")
    t = service.post("/api/ai/sessions", json={}).json()["token"]
    monkeypatch.setattr(settings, "auth_mode", "clerk")
    assert service.post("/api/tools/list_documents", json={}, headers={"X-AI-Token": t}).status_code == 401


def test_image_of_another_member_cannot_be_inserted(service, alice_doc, sample_hwpx):
    img = service.post(f"/api/documents/{alice_doc}/images", files={"file": ("a.png", PNG, "image/png")}, headers=login()).json()["image_id"]
    bob = login("user_bob")
    bobs = service.post("/api/documents", files={"file": ("b.hwpx", sample_hwpx, "application/hwp+zip")}, headers=bob).json()["id"]
    text, err = call_tool(service, "insert_image", {"document_id": bobs, "image_id": img, "after": 2}, bob)
    assert err and "TARGET_NOT_FOUND" in text
    assert not call_tool(service, "insert_image", {"document_id": alice_doc, "image_id": img, "after": 2}, login())[1]


def test_local_documents_are_invisible_in_service_mode(service, sample_hwpx, monkeypatch):
    monkeypatch.setattr(settings, "auth_mode", "local")
    ownerless = service.post("/api/documents", files={"file": ("a.hwpx", sample_hwpx, "application/hwp+zip")}).json()["id"]
    monkeypatch.setattr(settings, "auth_mode", "clerk")
    assert service.get(f"/api/documents/{ownerless}", headers=login()).status_code == 404


def test_code_that_forgets_the_owner_fails_instead_of_opening_everything(service):
    from app.db import SessionLocal
    from app.services.documents import DocumentService
    from app.services.search import search

    with SessionLocal() as db:
        with pytest.raises(RuntimeError):
            DocumentService(db)
        with pytest.raises(RuntimeError):
            search(db, "x")


def test_deleting_a_document_removes_images_and_tool_records(service, alice_doc):
    from app.db import SessionLocal
    from app.models import Asset, ToolCall

    service.post(f"/api/documents/{alice_doc}/images", files={"file": ("a.png", PNG, "image/png")}, headers=login())
    call_tool(service, "read_document", {"document_id": alice_doc}, login())
    did = uuid.UUID(alice_doc)
    with SessionLocal() as db:
        assert db.query(Asset).filter_by(document_id=did).count() and db.query(ToolCall).filter_by(document_id=did).count()
    assert service.delete(f"/api/documents/{alice_doc}", headers=login()).status_code == 204
    with SessionLocal() as db:
        assert not db.query(Asset).filter_by(document_id=did).count() and not db.query(ToolCall).filter_by(document_id=did).count()


# 한도·공용 자원·회원 상태 -----------------------------------------------------------


def test_quota_stops_new_documents_but_never_a_save(service, sample_hwpx, monkeypatch):
    carol = login("user_carol")
    mine = service.post("/api/documents", files={"file": ("a.hwpx", sample_hwpx, "application/hwp+zip")}, headers=carol).json()["id"]
    monkeypatch.setattr(settings, "user_max_documents", 1)
    r = service.post("/api/documents/new", json={"title": "둘째"}, headers=carol)
    assert r.status_code == 403 and r.json()["detail"]["code"] == "QUOTA_EXCEEDED"
    assert "QUOTA_EXCEEDED" in call_tool(service, "create_document", {"title": "둘째", "markdown": ""}, carol)[0]
    monkeypatch.setattr(settings, "user_max_documents", 0)
    monkeypatch.setattr(settings, "user_max_storage_mb", 0.001)
    assert service.post("/api/documents", files={"file": ("b.hwpx", sample_hwpx, "application/hwp+zip")}, headers=carol).status_code == 403
    assert not call_tool(service, "replace_text", {"document_id": mine, "find": "hello", "replace": "저장됨"}, carol)[1]


def test_server_key_and_font_list_are_not_shared(service, monkeypatch):
    from app import fonts

    monkeypatch.setattr(settings, "cdt_api_key", "cdt_company_key")
    assert service.get("/api/ai/key", headers=login()).status_code == 401
    assert service.post("/api/ai/chat", json={"document_id": str(uuid.uuid4()), "message": "안녕"}, headers=login()).status_code == 401
    before = fonts.fonts()
    assert service.post("/api/fonts", json={"fonts": [{"family": "앨리스 글꼴"}]}, headers=login()).json() == {"count": 0}
    assert fonts.fonts() == before


class _Reply:
    def __init__(self, status, body=None):
        self.status_code, self._body = status, body

    def json(self):
        return self._body

    def raise_for_status(self):
        if self.status_code >= 400:
            raise accounts.httpx.HTTPStatusError("x", request=None, response=None)


@pytest.mark.parametrize(
    ("reply", "status"),
    [(_Reply(200, {"member": {"status": "active"}}), 200), (_Reply(200, {"member": {"status": "suspended"}}), 403), (_Reply(200, {"member": {"status": "deleted"}}), 403), (_Reply(410), 403), (_Reply(404), 200), (_Reply(500), 200)],
    ids=["이용 중", "정지", "탈퇴", "탈퇴(410)", "아직 원장에 없음", "계정 서버 장애"],
)
def test_member_status_from_account_service(service, monkeypatch, reply, status):
    asked = []
    monkeypatch.setattr(settings, "account_secret", "cda_test")
    monkeypatch.setattr(accounts, "_status", {})
    monkeypatch.setattr(accounts, "_touched", {})
    monkeypatch.setattr(accounts, "_send_touch", lambda uid: asked.append(("touch", uid)))
    monkeypatch.setattr(accounts, "_request", lambda m, p, t: asked.append((m, p)) or reply)
    for _ in range(3):
        assert service.get("/api/documents", headers=login()).status_code == status
    assert [a for a in asked if a[0] == "GET"] == [("GET", "/api/v1/members/user_alice")]  # 캐시한다
    assert [a for a in asked if a[0] == "touch"] == ([("touch", "user_alice")] if status == 200 else [])


class _Reply:
    def __init__(self, status=200, **member):
        self.status_code, self._member = status, {"status": "active", "email": "a@core.today", "emailVerified": True, **member}

    def raise_for_status(self):
        if self.status_code >= 400:
            raise accounts.httpx.HTTPStatusError("x", request=None, response=None)

    def json(self):
        return {"member": self._member}


@pytest.mark.parametrize(
    "reply, status",
    [
        pytest.param(_Reply(), 200, id="사내"),
        pytest.param(_Reply(email="A@CORE.TODAY"), 200, id="대문자"),
        pytest.param(_Reply(email="a@gmail.com"), 403, id="바깥"),
        pytest.param(_Reply(email="a@core.today.evil.com"), 403, id="비슷한 도메인"),
        pytest.param(_Reply(email="core.today"), 403, id="이메일이 아님"),
        pytest.param(_Reply(emailVerified=False), 403, id="확인하지 않은 이메일"),
        pytest.param(_Reply(email=None), 403, id="이메일 없음"),
        pytest.param(_Reply(status="suspended"), 403, id="정지"),
        pytest.param(_Reply(404), 403, id="원장에 없음"),
        pytest.param(_Reply(500), 403, id="서버 오류면 막는다"),
    ],
)
def test_before_opening_only_listed_domains_get_in(service, monkeypatch, reply, status):
    monkeypatch.setattr(settings, "account_secret", "cda_test")
    monkeypatch.setattr(settings, "member_email_domains", ["core.today"])
    monkeypatch.setattr(accounts, "_status", {})
    monkeypatch.setattr(accounts, "_touched", {})
    monkeypatch.setattr(accounts, "_send_touch", lambda uid: None)
    monkeypatch.setattr(accounts, "_request", lambda m, p, t: reply)
    assert service.get("/api/documents", headers=login()).status_code == status


def test_managed_database_url_uses_our_driver():
    for given in ("postgres://u:p@h:5432/d", "postgresql://u:p@h:5432/d", "postgresql+psycopg://u:p@h:5432/d"):
        assert Settings(_env_file=None, database_url=given).database_url == "postgresql+psycopg://u:p@h:5432/d"
    assert Settings(_env_file=None, database_url="sqlite:///x.db").database_url == "sqlite:///x.db"


def test_service_mode_refuses_to_start_half_configured():
    with pytest.raises(RuntimeError, match="ACCOUNT_SECRET"):
        auth.validate_settings(Settings(_env_file=None, auth_mode="clerk", clerk_authorized_parties=[WEB], member_email_domains=["core.today"]))
    with pytest.raises(RuntimeError, match="AUTHORIZED_PARTIES"):
        auth.validate_settings(Settings(_env_file=None, auth_mode="clerk"))
    with pytest.raises(RuntimeError, match="ISSUER"):
        auth.validate_settings(Settings(_env_file=None, auth_mode="clerk", clerk_issuer="http://x", clerk_authorized_parties=[WEB]))
    auth.validate_settings(Settings(_env_file=None, auth_mode="clerk", clerk_authorized_parties=[WEB]))
    auth.validate_settings(Settings(_env_file=None))


def test_event_stream_does_not_hold_a_database_connection_and_ends(service, alice_doc, monkeypatch):
    from app.db import engine

    monkeypatch.setattr(settings, "events_max_seconds", 0)
    held = engine.pool.checkedout() if hasattr(engine.pool, "checkedout") else None
    with service.stream("GET", f"/api/documents/{alice_doc}/events", headers=login()) as r:
        assert r.status_code == 200 and "event: ready" in "".join(r.iter_text())
    if held is not None:
        assert engine.pool.checkedout() <= held


def test_old_sqlite_database_gains_owner_columns(tmp_path, monkeypatch):
    """1.1.0 데스크톱의 DB 파일(소유자 열 없음)을 새 판이 그대로 연다."""
    import sqlite3

    from app import db as dbmod

    path = tmp_path / "editor.db"
    eng = dbmod.make_engine(f"sqlite:///{path}")
    monkeypatch.setattr(dbmod, "engine", eng)
    dbmod.init_db()
    with sqlite3.connect(path) as raw:
        for t in ("documents", "ai_sessions"):
            raw.execute(f"DROP INDEX ix_{t}_owner_id")
            raw.execute(f"ALTER TABLE {t} DROP COLUMN owner_id")
        raw.execute("INSERT INTO documents (id, title, filename, format, created_at, updated_at) VALUES ('a1', '옛 문서', 'a.hwpx', 'hwpx', '2026-12-01', '2026-12-01')")
    dbmod.init_db()
    dbmod.init_db()  # 두 번 떠도 같다
    with sqlite3.connect(path) as raw:
        assert raw.execute("SELECT title, owner_id FROM documents").fetchall() == [("옛 문서", None)]
    eng.dispose()
