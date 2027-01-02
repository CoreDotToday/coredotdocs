"""시험용 my.core.today와 게이트웨이(팀·키·단가표·모델). 화면 시험 서버(service_server.py)도 쓴다."""

from __future__ import annotations

import json
import re

import httpx


class FakeAccount:
    def __init__(self):
        self.members = {"user_alice": "active", "user_bob": "active", "user_carol": "active"}
        self.orgs = {"org_design": {"name": "디자인팀", "roles": {"user_alice": "owner", "user_bob": "member"}}}
        self.links: dict[str, str] = {}
        self.keys: dict[str, str] = {}  # 살아 있는 키 → 팀
        self.teams = [{"team_id": "team_1", "account_org_id": "org_design", "account_roster": True}, {"team_id": "team_personal", "is_personal": True}]
        self.credits = 1000.0
        self.calls: list[tuple] = []
        self.down = False

    def _reply(self, status, body=None):
        return httpx.Response(status, json=body if body is not None else {}, request=httpx.Request("GET", "https://fake.invalid"))

    def account(self, method, path, timeout, body=None):
        self.calls.append((method, path, body))
        if self.down:
            raise httpx.ConnectError("down")
        path, _, query = path.removeprefix("/api/v1/").partition("?")
        member = query.removeprefix("member=")
        if path == "members/batch":
            return self._reply(200, {"members": [{"id": i, "status": self.members[i]} for i in body["ids"] if i in self.members]})
        if m := re.fullmatch(r"members/(\w+)", path):
            if m[1] not in self.members:
                return self._reply(404)
            return self._reply(200, {"member": {"id": m[1], "status": self.members[m[1]], "email": f"{m[1]}@core.today", "emailVerified": True}})
        if m := re.fullmatch(r"members/(\w+)/workspaces", path):
            mine = [{"id": i, "kind": "business", "name": o["name"], "role": o["roles"][m[1]], "canTopUp": o["roles"][m[1]] != "member"} for i, o in self.orgs.items() if m[1] in o["roles"]]
            return self._reply(200, {"items": [{"id": "personal", "kind": "personal", "name": "개인"}, *mine], "last": {"app": None, "anyApp": None}})
        if re.fullmatch(r"members/\w+/(touch|workspace)", path):
            return self._reply(200, {"ok": True})
        if m := re.fullmatch(r"orgs/(\w+)", path):
            org = self.orgs.get(m[1])
            return self._reply(200, {"org": {"id": m[1], "name": org["name"]}, "member": {"id": member, "role": org["roles"].get(member)}}) if org else self._reply(404)
        if m := re.fullmatch(r"org-links/(\w+)(/balance)?", path):
            if method == "PUT":
                if self.orgs[body["orgId"]]["roles"].get(body["memberId"]) not in ("owner", "admin"):
                    return self._reply(403)
                self.links[m[1]] = body["orgId"]
                return self._reply(200, {"ok": True})
            if m[1] not in self.links:
                return self._reply(404)
            org = {"id": self.links[m[1]], "name": "디자인팀"}
            return self._reply(200, {"org": org, "credits": self.credits, "blocked": False} if m[2] else {"org": org})
        raise AssertionError(f"모르는 요청: {method} {path}")

    def gateway(self, method, path, bearer, body=None):
        self.calls.append((method, path, body, bearer))
        if path == "/teams":
            return self.teams
        assert method == "POST" and path.startswith("/api-keys?team_id="), path
        team = path.split("=")[1]
        key = f"cdt_team_key_{len(self.keys) + 1}"
        self.keys[key] = team
        return {"api_key": key, "uid": f"uid_{len(self.keys)}", "team_id": team}

    def transport(self, method, url, headers, body):
        """app.llm.gateway의 전송 자리: 키를 확인하고 정해진 답을 준다."""
        key = headers["Authorization"].removeprefix("Bearer ")
        self.calls.append((method, url, key, headers.get("X-App-Id")))
        if key not in self.keys:
            return 401, {"error": {"message": "invalid"}}
        if method == "GET":
            return 200, {"models": []}
        if self.credits <= 0:
            return 402, {"error": {"message": "insufficient"}}
        return 200, {"content": [{"type": "text", "text": f"답입니다 ({json.dumps(body['model'])})"}], "usage": {"input_tokens": 3, "output_tokens": 2}, "stop_reason": "end_turn"}

    def install(self, patch):
        """patch(대상, 이름, 값) — 시험은 monkeypatch.setattr, 화면 시험 서버는 setattr."""
        from app import accounts, workspaces
        from app.llm import gateway

        patch(accounts, "_request", self.account)
        patch(workspaces, "_gateway", self.gateway)
        patch(gateway, "http_transport", self.transport)
