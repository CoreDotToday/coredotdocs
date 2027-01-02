from __future__ import annotations

from fastapi import APIRouter
from pydantic import BaseModel, Field

from .. import fonts as registry
from ..auth import service_mode

router = APIRouter(prefix="/api/fonts", tags=["fonts"])


class FontItem(BaseModel):
    family: str = Field(min_length=1, max_length=200)
    localized: str | None = Field(default=None, max_length=200)


class FontsBody(BaseModel):
    fonts: list[FontItem] = Field(max_length=5000)


@router.post("")
def set_fonts(body: FontsBody):
    if service_mode():  # 목록은 서버에 하나뿐이다: 한 회원의 설치 글꼴이 다른 회원의 AI 편집에 섞이지 않게 받지 않는다
        return {"count": 0}
    n = registry.set_fonts([registry.Font(f.family, f.localized) for f in body.fonts])
    return {"count": n}


@router.get("")
def list_fonts():
    return {"fonts": [{"family": f.family, "localized": f.localized} for f in registry.fonts()]}
