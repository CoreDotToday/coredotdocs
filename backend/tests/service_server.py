"""화면 시험(frontend/e2e-service)용 서비스 모드 서버. 검증 코드는 실제 것이고 Clerk의 JWKS(시험 키)와 my.core.today·게이트웨이(fake_account.py)만 바꾼다.

시험용 로그인 토큰을 SERVICE_TOKENS 파일에 쓴다. 배포물에는 들어가지 않는다(tests/).
실행: cd backend && SERVICE_TOKENS=/tmp/t.json EDITOR_DATABASE_URL=… EDITOR_CORS_ORIGINS='["http://localhost:3001"]' uv run python -m tests.service_server
"""

import json
import os
import pathlib
import time

import jwt
import uvicorn
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives.asymmetric import rsa

WEB, PORT = "http://localhost:3001", 8001
os.environ |= {"EDITOR_AUTH_MODE": "clerk", "EDITOR_CLERK_ISSUER": "https://clerk.test.invalid", "EDITOR_CLERK_AUTHORIZED_PARTIES": json.dumps([WEB]), "EDITOR_ACCOUNT_SECRET": "cda_test", "EDITOR_AI_KEY_SECRET": Fernet.generate_key().decode()}

from app import auth  # noqa: E402  환경 변수를 정한 뒤에 읽는다
from app.main import app  # noqa: E402
from tests.fake_account import FakeAccount  # noqa: E402

FakeAccount().install(setattr)

key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
auth.jwks._fetch = lambda url: [{**json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key())), "kid": "e2e", "alg": "RS256"}]
now = int(time.time())
pathlib.Path(os.environ["SERVICE_TOKENS"]).write_text(json.dumps({u: jwt.encode({"sub": u, "iss": "https://clerk.test.invalid", "azp": WEB, "iat": now, "exp": now + 3600}, key, algorithm="RS256", headers={"kid": "e2e"}) for u in ("user_alice", "user_bob")}))

if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=PORT, log_level="warning")
