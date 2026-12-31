# 출처 (ORIGIN)

| 항목 | 값 |
|---|---|
| 원본 저장소 | https://github.com/genspark-ai/genoffice (GenOffice, Mainfunc, Inc.) |
| 라이선스 | Apache-2.0 (`LICENSE`), 원본 NOTICE는 `NOTICE-upstream`. `ee/`(GenOffice Enterprise License)는 가져오지 않았다 |
| 엔진(`packages/`)을 가져온 커밋 | `48483e84c3473831fbdaf42e9fcb490f2d14a780` (2026-12-31) — 2026-12-31에 다시 가져옴 (그 앞은 `7df0a4b`, 2026-12-15) |
| 편집기 렌더러(`apps/docs/src/renderer/`)를 가져온 커밋 | `8ab58a51433577a1317af4206137cee425b86606` (2026-10-23) |
| 기계가 읽는 기록 | `UPSTREAM.json` (`scripts/import-genoffice.mjs`가 쓴다) |

엔진과 렌더러의 커밋이 다르다. 상위 렌더러는 그 사이 리본·대화상자 컴포넌트와 `ai-provider`·`electron-utils` 패키지까지 한 덩어리로 묶여
(입구에서 닿는 닫힘이 132 → 342개) 우리 셸에 편집기 핵심만 떼어 넣을 수 없게 됐다. 그래서 자체 테스트를 가진 헤드리스 엔진만 올리고,
둘 사이에서 뜻이 바뀐 필드는 `shims/engine-bridge.ts`가 메운다(아래 "엔진과 렌더러 사이").

## 가져온 파일과 원본 경로

| 이 폴더 | 원본 경로 | 용도 |
|---|---|---|
| `packages/docx-engine/` (src·tests·scripts·package.json·tsconfig·vitest.config) | `packages/docx-engine/` | `parseDocx` → Block 나무, `saveDocx` paragraph-patch 저장, OOXML 생성 |
| `packages/zip-gate/` | `packages/zip-gate/` | docx-engine이 쓰는 zip 폭탄 게이트 |
| `tsconfig.base.json` | `tsconfig.base.json` | 패키지 tsconfig가 extends하는 공통 설정 (자체 테스트 실행용) |
| `packages/agent-core/src/{redact-range,redact-core}.ts`, `package.json` | `packages/agent-core/` | docx-engine이 가져오는 가리기(redact) 표식 상수 (그 밖의 agent-core는 가져오지 않음; `redact-core.ts`는 렌더러 쪽 커밋의 것) |
| `packages/pptx-engine/src/*.ts` 중 닫힘 20개, `package.json` | `packages/pptx-engine/` | docx-engine이 `@genoffice/pptx-engine/{chart-workbook,chartex-build,custgeom,dgm-hier,dgm-parts}`로 가져오는 파일과 거기서 닿는 파일 (차트 워크북·사용자 도형 기하·SmartArt; 그 밖은 가져오지 않음) |
| `apps/docs/src/renderer/` | `apps/docs/src/renderer/` 일부 | D3: Tiptap 편집기 확장·변환(`editor/`)·페이지네이션·글꼴 측정 (가져온 범위는 `apps/docs/src/renderer/ORIGIN.md`) |

추가(2026-10-24): `apps/docs/tests/truths.test.ts`(pure truths 실행기, 그대로), `apps/docs/src/renderer/doc-style-css.ts`·`hf-phantom.ts`(그대로).

## 경계 (설계 문서 04 §9.3-1, §12)

- 우리 코드는 이 폴더를 `@genoffice/docx-engine`·`@genoffice/apps/docs/src/renderer/*` 모듈 이름으로만 가져오며, 그 가져오기는 `frontend/src/lib/docx-engine.ts`·`frontend/src/lib/docx-editor.ts`(우리 래퍼)에만 둔다.
  `scripts/check-third-party.mjs`가 다른 곳의 `@genoffice/`·`genoffice` 언급을 막는다.
- 이 폴더의 코드는 coredotdocs의 다른 코드를 import하지 않는다.
- Next.js 번들은 `frontend/scripts/sync-genoffice.mjs`가 `packages/*/src`·`apps/docs/src/renderer`를 `frontend/vendor/genoffice-docx/`(git 무시, 빌드 산출물)로 복사한 것을 tsconfig `paths`로 읽는다.
  `@genoffice/*` 안의 서로 가져오기(zip-gate·agent-core/redact-range·pptx-engine/…)도 같은 `paths`로 푼다.
- 엔진 자체 테스트와 Word 실측 truths 중 pure 등급(`apps/docs/tests/truths.test.ts`, 그대로 복사)은 이 폴더 안에서 그대로 돈다: `cd frontend && pnpm test:genoffice`.
- 상위(GenOffice)의 개선을 다시 받아올 때는 아래 "다시 가져오기"의 절차를 따른다.

## 엔진과 렌더러 사이 (`shims/engine-bridge.ts`, 우리 코드)

`@genoffice/docx-engine`의 입구(`shims/docx-engine.ts`)는 엔진의 index를 그대로 다시 내보내되 `parseDocx`만 다리를 거치게 한다.
엔진 자체 테스트는 `../src/index`를 직접 읽으므로 다리를 거치지 않는다. 다리가 메우는 것 — 모두 차등 검사가 찾았고, 각각 시험이 있다:

| 엔진에서 바뀐 것 (8ab58a5 → 48483e8) | 그대로 두면 | 다리가 하는 일 |
|---|---|---|
| 표 셀의 테두리·음영을 "셀에 직접 준 것"(`borders`·`fill`)과 "표 스타일에서 온 것"(`styleBorders`·`styleFill`)으로 나눔 | 렌더러는 `borders`·`fill`만 그려 표 스타일의 머리글 행 선·줄무늬 음영이 사라진다 | 스타일 것을 밑에 깔아 합친다 (직접 준 것이 이긴다) |
| 정렬 낱말(`tblpXSpec=right`·`outside`)만 있는 떠 있는 표의 가로 좌표 자리표시 9360 → 0 | 렌더러가 그 값으로 오른쪽 여백을 셈해 표가 왼쪽 끝으로 밀린다 | 9360으로 되돌린다 |
| MathType OLE 수식과 수식 번호 필드를 풀어 고칠 수 있는 문단으로 내놓음 | 렌더러가 그 문단을 다시 만들 때 OLE·번호 필드를 실어 나르지 못해 수식이 OMML로, 번호가 고정 글자로 바뀐다 — 고치지 않아도 저장 때마다 | 예전처럼 보호 블록(원본 XML 그대로 저장)으로 되돌린다. 표 칸 안에 있으면 표를 통째로 |
| 글도 id도 없는 도형(`wps:cNvPr` id 없음)을 고칠 수 있는 글상자로 내놓고, 처음 넣는 글을 drawing 순번(`drawingIndex`)으로 찾아 써넣음 (2026-12-31) | 렌더러의 저장은 글상자를 `txbxIndex`·`shapeId`로만 찾아, 그 도형에 친 글이 저장할 때 소리 없이 빠진다 | 예전처럼 읽기 전용 글상자로 되돌린다 |

그 밖에 달라지는 것은 Word 실측에 맞춘 엔진의 개선이라 그대로 둔다: 테마 글꼴의 동아시아 칸을 문자 체계로 고르기(한국어 문서의 `바탕` → `맑은 고딕`),
저장된 표 격자가 비율보다 앞섬, 같은 종류의 스타일 참조가 겹치면 마지막 것, 오른쪽에서 왼쪽 쓰기 문단의 정렬·복합 문자 글꼴, 그림 앵커의 기준(`relH`·`relV`).
렌더러를 엔진과 같은 커밋으로 올리게 되면 `engine-bridge.ts`는 지운다.

## 다시 가져오기

```bash
# 1. 무엇이 달라지는지 먼저 본다 (아무것도 쓰지 않는다)
node scripts/import-genoffice.mjs --from <genoffice 체크아웃> --dry --list
# 2. 엔진을 가져온다: packages/docx-engine·zip-gate를 통째로, 그 소스가 가져오는 다른 패키지 파일은 닫힘만.
#    끝에 로컬 패치(scripts/genoffice-patches.mjs)를 "정확히 N번" 규칙으로 다시 건다 — 상위가 그 자리를 고쳤으면 멈춘다.
node scripts/import-genoffice.mjs --from <genoffice 체크아웃>
# 3. 엔진 자체 테스트(다리 없이) · Word 실측 truths(다리를 거쳐, 렌더러의 계산식으로)
cd frontend && pnpm test:genoffice
# 4. 차등 검사: 올리기 전 커밋의 엔진과 지금 엔진으로 같은 문서 묶음을 읽고, 우리 편집기 경로의 결과를 견준다
node scripts/engine-diff.mjs --base <올리기 전 git ref> --corpus <genoffice>/packages/docx-engine/tests:<genoffice>/apps/docs/tests
# 5. 우리 테스트와 E2E
cd frontend && pnpm test && pnpm typecheck && pnpm lint && pnpm test:e2e
```

차등 검사가 견주는 것: 블록 → 편집기 문서(화면에 그려지는 것), 문서 스타일 시트, 고치지 않은 저장에서 원본과 달라지는 부분, 편집기를 거쳤을 때
"바뀌었다"고 보는 블록 수(0이어야 원본 XML을 잃지 않는다), 모든 블록을 한 글자씩 고친 뒤 저장한 본문 XML. 2026-12-16 결과(문서 227개):
다리를 넣기 전 28개가 달랐고 그중 위 표의 세 가지가 렌더러와 어긋났다; 다리를 넣은 뒤 남은 25개의 차이는 위에 적은 엔진의 개선과
렌더러가 읽지 않는 새 필드뿐이다. 고친 저장의 본문 XML은 223개가 옛 엔진과 같고, 다른 4개는 겹친 스타일 참조 정리와 책갈피 끝 자리다.

2026-12-31 결과(문서 219개, 기준 `7df0a4b`): 198개가 같고 19개가 다르며 읽기 오류와 고친 저장의 본문 XML 차이는 없다. 다른 것은 오른쪽에서 왼쪽 쓰기
표식(`effective.rtl`·`effRtl`), 글상자 세로 정렬(`vAlign`), 표 안 표의 `model.preferredWidth`(고친 표를 쓸 때 선언한 너비 그대로 — Word와 같다),
그리고 **문단에 혼자 있는 줄 안 그림**이다: 엔진이 이것을 그림 블록(`type: image`)이 아니라 그림 run을 가진 문단으로 내놓는다. 편집기에서는
보호 블록(`docProtected`) 대신 문단 안 그림(`docInlineImage`)이 되어 고르고 크기를 바꿀 수 있고, 손대지 않은 저장은 바이트가 같다.
떠 있는 그림(wp:anchor)이 혼자 있는 문단은 전과 같이 그림 블록이다. 두 가지 그림의 크기·배치를 고치는 우리 코드는 `frontend/src/lib/docx-picture.ts`에 있다.

범위 `--scope all`은 렌더러까지 다시 가져온다. 지금은 쓰지 않는다(위 머리말의 까닭). `--dry`로 닫힘이 얼마나 되는지는 볼 수 있다.

Word 실측 truths 자료(`packages/docx-engine/tests/fixtures/truths/`)는 엔진 폴더 안에 있지만 기대값이 렌더러의 계산식에 묶여 있다.
엔진만 올리는 동안은 렌더러 쪽 커밋(8ab58a5)의 것을 그대로 둔다 — 그래야 "이 렌더러가 만족하던 384개를 새 엔진 위에서도 만족하는가"가 검사된다.

## coredotdocs의 변경 (2026)

- renderer 통합·페이지네이션·인쇄 및 보안 경계는 원본을 각색하거나 보완했다. 상세 범위는 renderer/ORIGIN.md와 Git 이력에 기록한다.
- `packages/docx-engine/tests/metafile-render.test.ts`는 Apache POI 문서에서 추출했던 그림 대신 자체 생성한 기하 도형을 사용한다. `scripts/generate-public-test-fixtures.mjs`로 4개 EMF/WMF와 머리말 그림 테스트용 PNG를 재생성한다. 기존 아이콘과 출처가 불명확한 로고는 배포 소스에서 제거했다.
- `tests/fixtures/truths/render-hf-inline-picture/probe.docx`의 그림 내용만 원본 크기의 체크무늬로 바꿨다. 레이아웃 XML과 테스트의 기하 조건은 유지한다. 단색 파란 사각형 fixture는 유지한다.
- `tests/field-display.test.ts`와 `tests/merge-field.test.ts`의 연락처·회사 도메인을 `example.invalid` 합성 값으로 바꿨다. HYPERLINK 캐시 텍스트와 MERGEFIELD 관계의 회귀 조건은 유지한다.
- 위 세 가지(자체 생성 도형으로 바꾼 그림 4개, 축소판 probe, 합성 연락처)와 렌더러의 외부 그림 차단은 `scripts/genoffice-patches.mjs`에 패치로 적어 두었다.
  다시 가져올 때마다 걸리고, `scripts/check-third-party.mjs`가 빠진 패치가 없는지 CI에서 검사한다. 2026-12-16에 다시 가져오면서 같은 그림을 쓰는
  새 시험(`ole-embed-preview.test.ts`)에도 같은 교체를 걸었다.
- 2026-12-16에 새로 들어온 바이너리 시험 자료는 `tests/fixtures/mathtype-axb.wmf`(828바이트)·`mathtype-equation.wmf`(1.3KB) 둘뿐이다.
  MathType이 수식(`Ax = b`, `ρ_L = L_total / A`)에서 만든 미리보기 메타파일로, 글꼴 이름과 도구 표식 말고는 든 것이 없어 그대로 두었다.
  새로 들어온 시험 소스(.ts) 169개에는 실제 연락처·도메인이 없다(전자우편 꼴 문자열 검색).
- 가져온 코드의 Apache-2.0 저작권·LICENSE·NOTICE 및 EMF 변환기의 독립 LICENSE는 유지한다.
