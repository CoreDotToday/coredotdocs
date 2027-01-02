# 고객용 서비스 (로그인이 있는 웹판)

작성일: 2027-01-02 · 상태: 내부 시험 서버가 떠 있다(`docs.apps.core.today`, 사내 이메일만). **고객에게는 아직 열지 않았다**

같은 코드가 두 가지로 뜬다. 기본은 로그인 없는 로컬 모드(데스크톱 앱, 내 컴퓨터 웹판)이고, 환경 변수를 넣으면 서비스 모드다.

| | 로컬 (`EDITOR_AUTH_MODE=local`, 기본) | 서비스 (`EDITOR_AUTH_MODE=clerk`) |
|---|---|---|
| 로그인 | 없음 | 코어닷투데이 공용 Clerk(`clerk.core.today`) |
| 보이는 문서 | 모두 | 자기 것만. 남의 문서는 없는 문서와 같다(404) |
| AI 도구 호출 | 토큰 없이 됨 | 로그인 또는 그 회원이 발급한 AI 토큰 |
| AI 사용료 | 사용자 키, 없으면 서버의 `EDITOR_CDT_API_KEY` | 고른 워크스페이스의 크레딧 (`EDITOR_AI_KEY_SECRET`이 없으면 사용자 키) |
| 설치 글꼴 목록 | 서버에 하나 | 받지 않음 (회원끼리 섞이지 않게) |
| 한도 | 없음 | 문서 300개, 2GB (새로 만들 때만. 저장은 막지 않는다) |
| 요청 수 | 제한 없음 | 회원당 1분에 요청 600, 새 문서·그림 30, AI 채팅 20. 채팅은 동시에 3개 |
| 탈퇴 회원의 문서 | 해당 없음 | 30일 뒤 지움 |
| 리비전 | 지우지 않음 | 최근 30일은 모두, 그보다 오래된 것은 하루에 마지막 하나(한국 시간) |

## 어떻게 막는가

- 화면(Next 서버)은 문서를 읽지 않는다. 브라우저가 Clerk 세션 토큰을 `Authorization`에 붙여 백엔드를 부르고, **백엔드가 토큰을 직접 검증한다**(`backend/app/auth.py`): RS256 서명(JWKS), 발급자, 만료, `azp`(우리 화면이 받은 토큰인가). Clerk 비밀 키는 어디에도 필요 없다.
- 라우터는 기본이 "로그인 필요"다. 로그인 없이 열리는 것은 `/api/health`와 `GET /api/tools`(도구 이름·설명)뿐이고, 새 경로가 빠지면 `tests/test_service_auth.py`가 실패한다.
- `DocumentService`·`search`는 서비스 모드에서 소유자 없이 만들면 예외를 낸다. 검사를 빠뜨린 코드는 모든 문서를 여는 대신 멈춘다.
- 회원 상태는 `my.core.today`에서 읽는다(5분 캐시). 정지·탈퇴면 403. 그 서버가 답하지 않으면 막지 않는다(coredot-account `docs/integration.md` 규칙 5).
- 설정이 빠지면(발급자, 화면 주소) 열린 채로 뜨지 않고 시작을 거부한다.

## 한도와 리비전 정리

- **요청 수**(`backend/app/limits.py`): 회원별 토큰 버킷. 넘으면 429(`RATE_LIMITED`)와 `Retry-After`. 메모리에 두므로 백엔드를 늘리면 함께 옮겨야 한다. 로그인하지 않은 요청은 세지 않는다 — 앞단 프록시에서 IP로 막는다.
- **리비전 정리**(`backend/app/services/retention.py`): 뜬 지 1분 뒤와 그 뒤 하루마다. 처음 올린 파일과 지금 내용은 언제나 남는다. 번호는 다시 매기지 않아 중간이 비고, 되돌리기는 남아 있는 리비전을 따라간다. 빈 구간을 건너 되돌리면 여러 편집이 한꺼번에 사라지므로 먼저 확인을 받는다(`FOREIGN_CHANGES`).

## AI 사용료 — 워크스페이스 크레딧

코어닷독스는 업무용 서비스라 **워크스페이스 크레딧**에서 뺀다(coredot-account `docs/service-model.md` 3.5). 돈은 우리를 거치지 않고, 게이트웨이가 원가 그대로 차감한다(`backend/app/workspaces.py`, 앞선 예는 Fund).

1. 워크스페이스의 소유자·관리자가 채팅 패널에서 "AI 연결하기"를 누른다. 백엔드가 그 사람의 로그인으로 게이트웨이에 **언어 모델만 부를 수 있는 키**(`@llm`, 다른 크레딧으로 넘어가지 않음)를 만들고, 암호화해 `ai_connections`에 둔다. 키는 화면으로 나가지 않는다.
2. `my.core.today`에 연결(`org-links`)을 적는다. 고객은 그 화면의 "연결된 서비스"에서 언제든 끊을 수 있다.
3. 구성원이 채팅을 보낼 때마다 구성원인지(1분 캐시)와 연결이 살아 있는지(캐시 없음)를 확인한다. 확인하지 못하면 보내지 않는다.

- `EDITOR_AI_KEY_SECRET`을 잃거나 바꾸면 모든 워크스페이스가 다시 연결해야 한다. DB 백업과 따로, 함께 보관한다.
- 고객이 끊은 뒤에도 게이트웨이의 키 자체는 남는다(쓰지 않는다). 완전히 없애려면 콘솔에서 지운다.

## 탈퇴한 회원

하루 한 번(`backend/app/services/departed.py`) `my.core.today`에 회원 상태를 묻는다.

- 탈퇴를 처음 본 날부터 **30일** 뒤 문서·그림·대화·도구 기록·AI 토큰을 지운다. 되돌릴 수 없어, 지우기 직전에 상태를 한 번 더 묻고 모르면 지우지 않는다.
- **조사 중인 회원**은 `EDITOR_HOLD_MEMBERS`에 회원 번호를 넣는다. 뺄 때까지 지우지 않는다.
- 정지된 적이 있거나 조사 대상이었던 회원은 **회원 번호와 시각(처음·마지막 이용, 정지, 탈퇴)만 탈퇴 뒤 1년** 둔다. 정지 이유는 `my.core.today`가 알려 주지 않아 여기에 없다. 그 밖의 회원은 기록도 함께 지운다.
- DB 백업에는 백업이 지워질 때까지 남는다.

## 배포

백엔드와 화면은 따로 뜬다. **백엔드는 반드시 프로세스 하나**다 — 실시간 알림과 편집 세션이 메모리에 있다(`services/events.py`, `services/live.py`). 늘리려면 먼저 Redis로 옮긴다.

화면 주소는 `docs.core.today`다(2027-01-02 결정). `my.core.today`에 앱 `docs`로 등록했다. 백엔드 주소는 예시이고, 두 주소 모두 `*.core.today`여야 공용 Clerk를 그대로 쓴다.

백엔드 (`backend/Dockerfile`, 포트 8000, 상태 확인 `/api/health`, 복제본 1):

| 변수 | 값 |
|---|---|
| `EDITOR_AUTH_MODE` | `clerk` |
| `EDITOR_CLERK_AUTHORIZED_PARTIES` | `["https://docs.core.today"]` — 화면 주소. 늘리면 여기와 아래 CORS 둘 다 |
| `EDITOR_CORS_ORIGINS` | `["https://docs.core.today"]` |
| `EDITOR_ALLOWED_HOSTS` | `["docs-api.apps.core.today"]` |
| `EDITOR_DATABASE_URL` | `postgresql://…` (PostgreSQL 17 이상, `pg_trgm` 확장을 만들 권한) |
| `EDITOR_ACCOUNT_SECRET` | `cda_…` — 2027-01-02에 발급했다(저장소에 없다). coredot-account에서 `npm run app:create -- docs "코어닷독스" docs.core.today`를 다시 실행하면 새로 나오고 **이전 것은 즉시 무효**다. 없으면 정지·탈퇴 확인을 하지 않는다 |
| `EDITOR_MEMBER_EMAIL_DOMAINS` | `["core.today"]` — 공개 전 시험. 확인된 이메일이 이 도메인인 회원만 들인다. 이때는 회원 서버가 답하지 않으면 막는다. 비우면 모든 회원에게 열린다 |
| `EDITOR_USER_MAX_DOCUMENTS`, `EDITOR_USER_MAX_STORAGE_MB` | 기본 300, 2048. 0은 한도 없음 |
| `EDITOR_USER_REQUESTS_PER_MINUTE`, `…_CREATES_PER_MINUTE`, `…_CHATS_PER_MINUTE`, `EDITOR_USER_CONCURRENT_CHATS` | 기본 600, 30, 20, 3. 0은 한도 없음 |
| `EDITOR_AI_KEY_SECRET` | AI 키를 암호화하는 비밀. `python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"` |
| `EDITOR_DEPARTED_KEEP_DAYS`, `EDITOR_ABUSE_RECORD_DAYS` | 기본 30, 365 |
| `EDITOR_HOLD_MEMBERS` | `["user_…"]` — 조사 중이라 지우지 않을 회원 |
| `EDITOR_REVISION_KEEP_DAYS` | 기본 30. 0은 지우지 않음 |

화면 (`frontend/Dockerfile`, **빌드 폴더는 저장소 뿌리**, 포트 3000). 둘 다 실행할 때 읽으므로 이미지를 다시 만들지 않는다:

| 변수 | 값 |
|---|---|
| `EDITOR_CLERK_PUBLISHABLE_KEY` | Clerk 운영 인스턴스의 공개 키(`pk_live_…`) |
| `API_PUBLIC_URL` | `https://docs-api.apps.core.today` |

앞단 프록시는 업로드 50MB와 끊기지 않는 응답(`text/event-stream`)을 허용해야 한다.

기존 DB는 시작할 때 `owner_id` 열이 더해진다. 로컬 모드로 쓰던 문서는 주인이 없어 서비스 모드에서는 아무에게도 보이지 않는다.

## 시험

```bash
cd backend && uv run pytest -q tests/test_service_*.py   # 토큰·회원 사이의 벽·한도·회원 상태·리비전 정리·워크스페이스 사용료·탈퇴 회원
cd frontend && pnpm test:e2e:service                         # 로그인한 화면 (Clerk 스크립트만 가짜, 토큰 검증은 실제 백엔드)
```

## 아직 없는 것

- 정식 주소 `docs.core.today` 연결, 개인정보 처리방침에 보관 기간 적기(공개 전).
- 문서 공유·공동 편집, 외부 AI 앱 연결(MCP — 지금의 연결 프로그램은 저장소 안에 있어 고객이 쓸 수 없다. 서비스 화면에서는 숨긴다).
