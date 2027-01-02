from typing import Literal

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="EDITOR_", env_file=".env", extra="ignore")

    database_url: str = "postgresql+psycopg://coredotdocs:coredotdocs@127.0.0.1:5441/coredotdocs"
    cors_origins: list[str] = ["http://localhost:3000", "http://127.0.0.1:3000"]
    # DNS rebinding 방지. Docker 내부 서비스 이름은 배포 설정에서 명시적으로 추가한다.
    allowed_hosts: list[str] = ["localhost", "127.0.0.1", "::1"]
    # local: 로그인 없음 (데스크톱 앱·내 컴퓨터 웹판). clerk: 고객용 서비스 — 모든 API가 로그인을 요구하고 문서는 주인만 본다 (app/auth.py)
    auth_mode: Literal["local", "clerk"] = "local"
    clerk_issuer: str = "https://clerk.core.today"
    clerk_authorized_parties: list[str] = []  # 세션 토큰의 azp로 받아 줄 화면 주소 (예: ["https://docs.core.today"])
    # 코어닷 계정(my.core.today): 회원 정지·탈퇴 확인과 이용 보고. 비밀이 없으면 하지 않는다.
    account_base: str = "https://my.core.today"
    account_app_id: str = "docs"
    account_secret: str | None = None
    # 공개 전 시험: 이 도메인의 확인된 이메일을 가진 회원만 들인다 (예: ["core.today"]). 비우면 모든 회원.
    member_email_domains: list[str] = []
    # 회원당 한도 (서비스 모드). 새 문서·올리기·그림에만 건다 — 이미 연 문서의 저장은 막지 않는다. 0이면 한도 없음.
    user_max_documents: int = 300
    user_max_storage_mb: int = 2048
    # 회원당 1분 한도 (app/limits.py). create는 새 문서·올리기·그림, chat은 AI 채팅 보내기. 0이면 한도 없음.
    user_requests_per_minute: int = 600
    user_creates_per_minute: int = 30
    user_chats_per_minute: int = 20
    user_concurrent_chats: int = 3
    # 이 날수까지의 리비전은 모두 두고, 더 오래된 것은 하루 하나만 남긴다 (서비스 모드, services/retention.py). 0이면 지우지 않는다.
    revision_keep_days: int = 30
    # 탈퇴한 회원 (서비스 모드, services/departed.py): 문서는 며칠 뒤에 지우고, 부정 이용 기록은 며칠까지 두는가. 조사 중인 회원은 지우지 않는다.
    departed_keep_days: int = Field(30, ge=1)
    abuse_record_days: int = Field(365, ge=1)
    hold_members: list[str] = []
    # AI 사용료를 고객의 워크스페이스 크레딧에서 낸다 (app/workspaces.py). 워크스페이스별 키를 암호화하는 비밀(Fernet 키).
    # 비우면 회원이 자기 API 키를 넣는다. 바꾸면 모든 워크스페이스가 다시 연결해야 한다.
    ai_key_secret: str | None = None
    # 이벤트 스트림 하나의 수명(초, 서비스 모드): 끝나면 화면이 다시 연결하며 로그인·권한을 다시 확인한다
    events_max_seconds: float = 600
    # 로컬 UI의 토큰 없는 도구 호출을 허용할지. 도구 호출 정책이며 전체 API 인증을 제공하지 않는다.
    allow_anonymous_tools: bool = True
    output_limit: int = 24_000
    max_upload_bytes: int = 50 * 1024 * 1024
    # 앱 내 LLM 채팅 (core.today 게이트웨이). 키는 요청마다 X-CDT-Key로 받고 저장하지 않는다.
    # EDITOR_CDT_API_KEY는 키를 넣지 않은 요청의 대체값(개발·테스트용)이다.
    cdt_api_base: str = "https://api.core.today"
    cdt_api_key: str | None = None
    chat_max_rounds: int = 12
    chat_max_tokens: int = 4096

    @field_validator("database_url")
    @classmethod
    def _psycopg3(cls, url: str) -> str:
        """관리형 DB가 주는 주소(postgres://…)를 그대로 넣어도 우리가 쓰는 드라이버(psycopg 3)로 연다."""
        scheme, sep, rest = url.partition("://")
        return f"postgresql+psycopg://{rest}" if sep and scheme in {"postgres", "postgresql"} else url


settings = Settings()
