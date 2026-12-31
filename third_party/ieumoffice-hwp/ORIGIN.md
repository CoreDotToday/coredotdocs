# 출처 (ORIGIN)

| 항목 | 값 |
|---|---|
| 원본 저장소 | https://github.com/pblsketch/openoffice (IeumOffice, GenOffice 포크) |
| 라이선스 | Apache-2.0 (`LICENSE`), 원본 NOTICE는 `NOTICE-upstream` |
| 가져온 커밋 | `5fda8298a042318048a768e10fadadcc02a6d49c` (2026-10-22) |
| 가져온 날짜 | 2026-10-23 |

## 가져온 파일

| 이 폴더 | 원본 경로 | 바꾼 점 |
|---|---|---|
| `agent-plugin.mjs` | `apps/hwp/studio-plugin/agent-plugin.mjs` | 식별자만: `ieum-agent`→`coredotdocs-agent`, `ext:ieum-*`→`ext:cdd-*`, `ieum:file-command`→`cdd:file-command`, CSS 클래스 `ieum-change-marks`→`cdd-change-marks` |
| `agent-plugin.d.mts` | `apps/hwp/studio-plugin/agent-plugin.d.mts` | 같은 식별자 치환 |
| `rhwp-patches.mjs` | `apps/hwp/scripts/rhwp-patches.mjs` | 스킴 패치(`sdk-scheme`·`studio-scheme`) 제거(우리는 HTTP로 서빙), 플러그인 모듈 이름 `@coredotdocs/agent-plugin`, 플러그인 id |
| `build-studio.mjs` | `apps/hwp/scripts/build-studio.mjs` | 캐시·출력 경로를 coredotdocs 배치(`frontend/node_modules/.cache`, `frontend/public/rhwp`)로, 엔진은 npm `@rhwp/core` 0.8.7. 빌드 스탬프에 `save-readback.mjs`를 더함(2026-12-16) |

## 뒤의 커밋에서 가져온 것 (2026-12-16, 상위 `852f65e937350946e8ee3b9177744beb0133184d` = IeumOffice 0.14.2)

상위 플러그인은 그 사이 rhwp 0.9.1의 호출에 맞춰 44개 모듈·6.7만 줄로 자랐고 호스트 호출 규약도 바뀌어(`insertToc`·`refreshToc`·`listStyles`·`installFileMenu`…)
통째로 다시 가져오지 않았다. 지금의 rhwp 0.8.7에서 그대로 통하는 정확성 수정 둘만 가져왔다:

| 이 폴더 | 원본 | 바꾼 점 |
|---|---|---|
| `save-readback.mjs` | `apps/hwp/studio-plugin/save-readback.mjs` (전체) | 머리의 출처 줄만 |
| `agent-plugin.mjs`의 `onDocumentEdit`·`LAYOUT_ONLY_MUTATIONS` | `apps/hwp/studio-plugin/agent-plugin.mjs` (상위 커밋 `82617f78d`의 해당 부분) | 없음. 우리 플러그인에서는 "사용자의 변경" 셈 한 곳이 이것으로 듣는다 |
| `agent-plugin.mjs`의 메서드 `savedCopiesAgree` | 같은 파일 | 없음 |

- `onDocumentEdit`: 자기 쪽만 다시 그리는 타이핑은 `document-changed` 없이 `document-mutated`만 낸다(30쪽 넘는 문서에서는 뒤따르는 조판도 없다).
  예전 플러그인은 그 타이핑을 사용자의 변경으로 세지 못해, AI 편집 되돌리기가 사용자가 그 뒤에 친 글까지 되돌렸다. 0.8.7 스튜디오가 두 이벤트를 모두 낸다는 것을 소스에서 확인했다(`input-handler.ts` `afterPageLocalEdit`).
- `savedCopiesAgree`: HWP로 쓴 결과를 다시 읽은 쪽수가 화면과 다를 때, HWP·HWPX 두 사본을 각각 다시 열어 쪽수가 서로 같고 구역 수·글이 지금 문서와 같은지 본다.
  우리 쪽 판정은 `frontend/src/lib/hwpx-preview.ts`의 `hwpReadbackValid`(규칙만 옮겨 다시 쓴 우리 코드).

같은 문제를 우리 코드로 고친 것(코드 이식 없음): 저장 파일의 미리보기에 지운 글이 남는 것(상위 결정 0146) → `backend/app/engine/preview.py`·`frontend/src/lib/hwpx-preview.ts`,
문서를 그대로 둔 AI 편집을 편집으로 세는 것(상위 `18d8e530e`) → `backend/app/tools/runner.py`, 보관본 복사 실패 시 읽어서 쓰기(상위 `7d3b3bebe`) → `desktop/save-file.js`.

## coredotdocs가 더한 것 (2026-12-31)

- `agent-plugin.mjs`·`agent-plugin.d.mts`의 메서드 `editSeq`: 플러그인이 올라간 뒤의 모든 편집을 세는 번호. 스튜디오의 `changeSeq`는
  `document-mutated`(글 입력)만 세어, 그림 크기·자리를 끌어 바꾸거나 개체 속성·셀 속성·쪽 설정 대화상자로 고친 것(`document-changed`만 낸다)은
  번호가 그대로였다 — 우리 편집 화면이 그 번호로 "올릴 것이 있는가"를 가려서 그런 편집은 서버에 올라가지도 저장되지도 않았다.
  세는 방법은 이 플러그인의 `onDocumentEdit` 그대로다(같은 편집이 두 이벤트를 내면 한 번). 우리 쪽은 `frontend/src/lib/studio.ts`의 `editSeqSource`.
- 스튜디오 패치 `cdd-picture-reflow`는 이 폴더가 아니라 `frontend/scripts/studio-format-patches.mjs`(우리 패치)에 있다.

## 경계 (설계 문서 04 §9.3-1)

- 우리 코드는 이 폴더를 두 진입점으로만 쓴다: 편집기 안 플러그인 `plugins.invoke("coredotdocs-agent", method, args)`와 빌드 `node third_party/ieumoffice-hwp/build-studio.mjs`.
- 이 폴더의 코드는 coredotdocs의 다른 코드를 import하지 않는다.
- `scripts/check-third-party.mjs`가 이 폴더 밖에 Apache 출처 표식·이음 식별자가 없는지 검사한다.
- 상위(IeumOffice)의 개선을 다시 받아올 때는 이 표의 "바꾼 점"만 다시 적용한다.
