// coredotdocs shim (not from GenOffice): 엔진과 편집기 렌더러의 가져온 커밋이 다를 때 그 사이를 메운다.
//
// 엔진(packages/docx-engine)은 2026-12-31 커밋, 렌더러(apps/docs/src/renderer)는 2026-10-23 커밋이다 (UPSTREAM.json).
// 그 사이 엔진의 문서 모델에서 "뜻이 바뀐 필드"는 타입 검사로 드러나지 않는다. 차등 검사(scripts/engine-diff.mjs)가
// 찾아낸 것만 여기서, 렌더러가 기대하는 예전 뜻으로 되돌린다. 엔진 자체 테스트는 이 다리를 거치지 않는다.
//
//  1. 표 셀의 테두리·음영: 엔진이 "셀에 직접 준 것"(borders·fill)과 "표 스타일에서 온 것"(styleBorders·styleFill)을 나눴다.
//     렌더러는 borders·fill만 그린다 → 스타일에서 온 것을 밑에 깔아 합친다 (셀에 직접 준 것이 이긴다).
//  2. 떠 있는 표의 가로 자리: 정렬 낱말(tblpXSpec=right·outside)만 있고 좌표가 없을 때 엔진이 자리표시 9360 대신 0을 준다.
//     렌더러는 그 값으로 오른쪽 여백을 셈하므로 0이면 표가 왼쪽 끝으로 밀린다 → 9360으로 되돌린다.
//  3. MathType 수식: 엔진이 OLE 수식과 수식 번호 필드를 풀어 고칠 수 있는 문단으로 내놓는다. 렌더러는 그 문단을 다시 만들 때
//     원본 OLE와 번호 필드를 실어 나르지 못해 수식이 OMML로, 번호가 고정 글자로 바뀐다 → 예전처럼 보호 블록으로 되돌려
//     저장할 때 원본 XML이 그대로 남게 한다.
//  4. 글이 없고 id도 없는 도형(wps:cNvPr id 없음, w:txbxContent 없음): 엔진이 이제 그런 도형에 처음 넣는 글을 "몇 번째 drawing인가"
//     (drawingIndex)로 찾아 써넣고, 그래서 고칠 수 있는 글상자로 내놓는다. 렌더러의 저장은 글상자를 txbxIndex와 shapeId로만 찾으므로
//     그 도형에 친 글은 저장할 때 소리 없이 빠진다 → 예전처럼 읽기 전용으로 되돌린다 (글을 넣을 수 없게 한다).
//
// 렌더러를 엔진과 같은 커밋으로 올리면 이 파일은 지운다.
import type { ParsedDoc } from '../packages/docx-engine/src/index'

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null

/** 정렬 낱말만 있는 오른쪽 떠 있는 표에 예전 엔진이 주던 가로 자리표시 (6.5인치 = 9360 트윕) */
const RIGHT_FLOAT_PLACEHOLDER_TWIPS = 9360
export const MATHTYPE_LABEL = 'MathType 수식'

/** 값 나무를 한 번씩 돈다 (문자열·바이트·Map 값 안은 들어가지 않을 것만 골라서). */
function walk(root: unknown, visit: (node: Obj) => void): void {
  const seen = new Set<object>()
  const stack: unknown[] = [root]
  while (stack.length) {
    const cur = stack.pop()
    if (!isObj(cur) || seen.has(cur)) continue
    seen.add(cur)
    if (ArrayBuffer.isView(cur) || cur instanceof ArrayBuffer) continue
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) if (isObj(cur[i])) stack.push(cur[i])
      continue
    }
    if (cur instanceof Map) {
      for (const v of cur.values()) if (isObj(v)) stack.push(v)
      continue
    }
    // 평범한 객체만: zip 핸들 같은 클래스 인스턴스 안으로는 들어가지 않는다
    const proto = Object.getPrototypeOf(cur)
    if (proto !== Object.prototype && proto !== null) continue
    visit(cur)
    for (const key in cur) {
      const v = cur[key]
      if (isObj(v)) stack.push(v)
    }
  }
}

function bridgeCell(node: Obj): void {
  if (isObj(node.styleBorders)) node.borders = isObj(node.borders) ? { ...node.styleBorders, ...node.borders } : { ...node.styleBorders }
  if (typeof node.styleFill === 'string' && node.fill === undefined) node.fill = node.styleFill
}

function bridgeFloat(node: Obj): void {
  const pos = node.floatPos
  if (node.floatSide !== 'right' || !isObj(pos)) return
  if ((pos.xSpec === 'right' || pos.xSpec === 'outside') && pos.xTwips === 0) pos.xTwips = RIGHT_FLOAT_PLACEHOLDER_TWIPS
}

/** 렌더러의 저장이 찾지 못하는 글상자(txbxIndex도 shapeId도 없다)는 글을 넣지 못하게 한다. */
function bridgeTextboxes(boxes: unknown[]): void {
  for (const box of boxes) {
    if (isObj(box) && box.txbxIndex === undefined && !box.shapeId) box.readOnly = true
  }
}

/** 이 블록(또는 그 안의 표 칸·글상자) 어딘가에 MathType에서 푼 수식이나 수식 번호 필드가 있는가. */
function holdsMathType(block: Obj): boolean {
  let found = false
  walk(block, (node) => {
    if (found) return
    if (typeof node.mathTypeFieldXml === 'string') found = true
    else if (typeof node.oleXml === 'string' && typeof node.omml === 'string') found = true
  })
  return found
}

/** 보호 블록에 보일 미리보기 글: 문단이면 run의 글을 이은 것. */
function plainText(block: Obj): string {
  const text = Array.isArray(block.runs) ? (block.runs as Obj[]).map((r) => (typeof r.text === 'string' ? r.text : '')).join('') : typeof block.previewText === 'string' ? block.previewText : ''
  return text.replace(/\s+/g, ' ').trim().slice(0, 200)
}

/** 보호 블록(예전 엔진의 passthrough와 같은 꼴)으로 바꾼다. 저장은 원본 XML 그대로다. */
function protect(block: Obj, label: string): void {
  const keep = ['id', 'docxIndex', 'originalXml', 'styleId', 'hidden', 'sdtShell', 'blockRevision', 'moveRevision', 'bookmarks', 'hiddenBookmarks', 'commentStarts', 'commentEnds']
  const previewText = plainText(block)
  const pageBreakBefore = isObj(block.format) && block.format.pageBreakBefore === true
  for (const key of Object.keys(block)) if (!keep.includes(key)) delete block[key]
  block.type = 'passthrough'
  block.label = label
  block.previewText = previewText
  if (pageBreakBefore) block.format = { pageBreakBefore: true }
}

/**
 * 엔진이 읽은 문서 모델을 렌더러가 기대하는 꼴로 맞춘다 (그 자리에서 고치고 같은 객체를 돌려준다). 두 번 불러도 결과가 같다.
 */
export function bridgeParsedDoc<T extends ParsedDoc>(parsed: T): T {
  const model = parsed as unknown as Obj
  if (model.__cddBridged) return parsed
  for (const block of (parsed.blocks ?? []) as unknown as Obj[]) {
    if ((block.type === 'paragraph' || block.type === 'heading' || block.type === 'listItem' || block.type === 'table') && block.originalXml !== undefined && holdsMathType(block)) protect(block, MATHTYPE_LABEL)
  }
  walk(parsed, (node) => {
    if ('styleBorders' in node || 'styleFill' in node) bridgeCell(node)
    if ('floatPos' in node) bridgeFloat(node)
    if (Array.isArray(node.textboxes)) bridgeTextboxes(node.textboxes)
  })
  Object.defineProperty(model, '__cddBridged', { value: true, enumerable: false })
  return parsed
}
