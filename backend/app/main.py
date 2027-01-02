from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI
from fastapi.middleware.cors import CORSMiddleware

from . import __version__
from .api import live, chat, documents, fonts, tools, workspaces
from .auth import current_user, service_mode, validate_settings
from .config import settings
from .db import init_db
from .request_security import LocalRequestMiddleware
from .services import departed, retention
from .services.events import bus


@asynccontextmanager
async def lifespan(app: FastAPI):
    validate_settings(settings)
    init_db()
    bus.loop = asyncio.get_running_loop()
    daily = []
    if service_mode() and settings.revision_keep_days > 0:
        daily.append(asyncio.create_task(retention.loop()))
    if service_mode() and settings.account_secret:
        daily.append(asyncio.create_task(departed.loop()))
    yield
    for task in daily:
        task.cancel()


app = FastAPI(title="코어닷독스", version=__version__, lifespan=lifespan, **({"docs_url": None, "redoc_url": None, "openapi_url": None} if service_mode() else {}))
app.add_middleware(CORSMiddleware, allow_origins=settings.cors_origins, allow_methods=["*"], allow_headers=["*"])
app.add_middleware(LocalRequestMiddleware, config=settings)
# 기본이 "로그인 필요": 새 경로를 더해도 열리지 않는다. 도구 라우터만 AI 토큰을 함께 받으므로 경로마다 적는다 (tests/test_service_auth.py가 지킨다)
_login = [Depends(current_user)]
app.include_router(documents.router, dependencies=_login)
app.include_router(tools.router)
app.include_router(workspaces.router, dependencies=_login)
app.include_router(chat.router, dependencies=_login)
app.include_router(live.router, dependencies=_login)
app.include_router(fonts.router, dependencies=_login)


@app.get("/api/health")
def health():
    return {"ok": True}
