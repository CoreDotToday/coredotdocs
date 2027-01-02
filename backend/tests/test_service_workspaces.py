"""AI 사용료를 워크스페이스 크레딧에서 내기 (app/workspaces.py)."""

from __future__ import annotations

import pytest
from cryptography.fernet import Fernet

from app import accounts, auth, limits, workspaces
from app.config import Settings, settings
from app.db import SessionLocal
from app.models import AiConnection
from tests.fake_account import FakeAccount
from tests.test_api import client  # noqa: F401
from tests.test_service_auth import WEB, alice_doc, login, service  # noqa: F401

W = "/api/ai/workspaces"


@pytest.fixture
def fake(service, monkeypatch):  # noqa: F811
    monkeypatch.setattr(settings, "account_secret", "cda_test")
    monkeypatch.setattr(settings, "ai_key_secret", Fernet.generate_key().decode())
    for name in ("_status", "_touched"):
        monkeypatch.setattr(accounts, name, {})
    monkeypatch.setattr(accounts, "_send_touch", lambda uid: None)
    monkeypatch.setattr(workspaces, "_roles", {})
    limits.reset()
    with SessionLocal() as db:
        db.query(AiConnection).filter_by(workspace_id="org_design").delete()
        db.commit()
    account = FakeAccount()
    account.install(monkeypatch.setattr)
    return account


def connect(c, user="user_alice"):
    return c.post(f"{W}/org_design/connect", headers=login(user))


def chat(c, doc, user="user_alice", workspace="org_design", **headers):
    return c.post("/api/ai/chat", json={"document_id": doc, "message": "안녕", "workspace_id": workspace}, headers={**login(user), **headers})


def test_owner_connects_and_chat_is_charged_to_the_workspace(service, fake, alice_doc):  # noqa: F811
    listed = service.get(W, headers=login()).json()
    assert listed["enabled"] and listed["selected"] == "org_design"
    assert [(w["id"], w["role_label"], w["can_connect"]) for w in listed["items"]] == [("org_design", "소유자", True)]
    assert service.get(f"{W}/org_design", headers=login()).json()["connected"] is False
    assert chat(service, alice_doc).json()["detail"]["code"] == "AI_NOT_CONNECTED"

    headers = login()
    r = service.post(f"{W}/org_design/connect", headers=headers)
    assert r.json() == {"connected": True, "credits": 1000.0, "blocked": False}
    made = next(c for c in fake.calls if c[0] == "POST" and c[1].startswith("/api-keys"))
    assert made[1] == "/api-keys?team_id=team_1" and made[3] == headers["Authorization"]
    assert made[2]["security"] == {"scopes": ["@llm"]} and made[2]["fallback_override"] == "never"
    assert fake.links == {"org_design": "org_design"}

    text = chat(service, alice_doc).text
    assert "답입니다" in text and "event: done" in text
    assert fake.calls[-1][2:] == ("cdt_team_key_1", "docs")  # 워크스페이스의 키와 서비스 이름으로 불렀다


def test_key_is_stored_encrypted_and_never_returned(service, fake, alice_doc):  # noqa: F811
    bodies = [connect(service).text, service.get(W, headers=login()).text, service.get(f"{W}/org_design", headers=login()).text, chat(service, alice_doc).text]
    assert not any("cdt_team_key" in b for b in bodies)
    with SessionLocal() as db:
        row = db.get(AiConnection, "org_design")
        assert "cdt_" not in row.key_cipher and workspaces._decrypt(row) == "cdt_team_key_1"


def test_members_use_it_but_only_owners_connect(service, fake):  # noqa: F811
    assert connect(service, "user_bob").status_code == 403
    assert fake.keys == {}
    assert connect(service).status_code == 200
    assert service.get(f"{W}/org_design", headers=login("user_bob")).json()["connected"] is True
    with SessionLocal() as db:
        assert workspaces.key_for(db, "user_bob", "org_design") == "cdt_team_key_1"


def test_outsiders_get_nothing(service, fake, alice_doc):  # noqa: F811
    connect(service)
    mine = service.post("/api/documents/new", json={"title": "캐럴", "markdown": "", "format": "hwpx"}, headers=login("user_carol")).json()["id"]
    assert chat(service, mine, "user_carol").status_code == 403
    for method, path in (("GET", "org_design"), ("PUT", "org_design/selected"), ("POST", "org_design/connect")):
        assert service.request(method, f"{W}/{path}", headers=login("user_carol")).status_code == 403
    assert service.get("/api/ai/models?workspace_id=org_design", headers=login("user_carol")).status_code == 403
    assert service.get(W, headers=login("user_carol")).json()["items"] == []


@pytest.mark.parametrize("bad", ["", "personal", "org_x/../../members/user_bob", "org_x?member=user_bob"])
def test_workspace_id_is_checked_before_it_goes_into_a_url(service, fake, alice_doc, bad):  # noqa: F811
    before = len(fake.calls)
    assert chat(service, alice_doc, workspace=bad).status_code == 422
    assert not [c for c in fake.calls[before:] if "orgs/" in c[1]]


def test_unlinking_at_my_core_today_stops_it_at_once(service, fake, alice_doc):  # noqa: F811
    connect(service)
    fake.links.clear()
    assert service.get(f"{W}/org_design", headers=login()).json()["connected"] is False
    assert chat(service, alice_doc).status_code == 409
    assert connect(service).json()["connected"] is True
    assert len(fake.keys) == 1  # 쓸 수 있는 키가 있으면 다시 만들지 않는다


def test_deleted_key_and_empty_balance_are_explained(service, fake, alice_doc):  # noqa: F811
    connect(service)
    fake.credits = 0
    assert '"code": "NO_CREDITS"' in chat(service, alice_doc).text
    fake.credits = 10
    fake.keys.clear()  # 고객이 콘솔에서 지웠다
    assert '"code": "AI_NOT_CONNECTED"' in chat(service, alice_doc).text
    assert service.get(f"{W}/org_design", headers=login()).json()["connected"] is False  # 화면에 연결 단추가 다시 나온다
    fake.keys["다른 키"] = "x"
    connect(service)
    assert "답입니다" in chat(service, alice_doc).text


def test_a_provider_401_does_not_drop_a_good_key(service, fake, alice_doc, monkeypatch):  # noqa: F811
    from app.llm import gateway

    connect(service)
    monkeypatch.setattr(gateway, "http_transport", lambda m, u, h, b: (200, {"models": []}) if m == "GET" else (401, {"error": {"message": "provider"}}))
    assert "AI_NOT_CONNECTED" not in chat(service, alice_doc).text
    assert service.get(f"{W}/org_design", headers=login()).json()["connected"] is True


def test_account_server_down_means_no_spending(service, fake, alice_doc):  # noqa: F811
    connect(service)
    workspaces._roles.clear()
    fake.down = True
    assert chat(service, alice_doc).status_code == 503


def test_personal_keys_are_not_used_when_workspaces_pay(service, fake, alice_doc):  # noqa: F811
    assert chat(service, alice_doc, workspace=None, **{"X-CDT-Key": "cdt_mine"}).status_code == 422
    assert not [c for c in fake.calls if "cdt_mine" in c]


def test_changed_secret_asks_to_connect_again(service, fake, alice_doc, monkeypatch):  # noqa: F811
    connect(service)
    monkeypatch.setattr(settings, "ai_key_secret", Fernet.generate_key().decode())
    assert chat(service, alice_doc).json()["detail"]["code"] == "AI_NOT_CONNECTED"
    connect(service)
    assert "답입니다" in chat(service, alice_doc).text


def test_workspace_without_a_credit_team(service, fake):  # noqa: F811
    fake.teams = []
    assert connect(service).json()["detail"]["code"] == "WORKSPACE_NOT_READY"


def test_off_without_the_secret_and_in_local_mode(service, client, monkeypatch):  # noqa: F811
    assert service.get(W, headers=login()).json()["enabled"] is False
    assert service.get(f"{W}/org_design", headers=login()).status_code == 404
    monkeypatch.setattr(settings, "auth_mode", "local")
    monkeypatch.setattr(settings, "ai_key_secret", "x")
    assert client.get(W).json()["enabled"] is False


def test_half_configured_secret_is_refused():
    base = {"_env_file": None, "auth_mode": "clerk", "clerk_authorized_parties": [WEB]}
    with pytest.raises(RuntimeError, match="ACCOUNT_SECRET"):
        auth.validate_settings(Settings(**base, ai_key_secret=Fernet.generate_key().decode()))
    with pytest.raises(RuntimeError, match="Fernet"):
        auth.validate_settings(Settings(**base, account_secret="x", ai_key_secret="short"))
