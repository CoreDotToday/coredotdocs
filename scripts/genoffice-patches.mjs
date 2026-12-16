// third_party/genoffice-docx/에 다시 거는 로컬 패치 (scripts/import-genoffice.mjs가 부른다).
// 규칙: 찾는 글이 파일에 정확히 `count`번 있어야 한다. 상위가 그 자리를 고쳐 수가 달라지면 가져오기를 멈춘다
// (조용히 빠진 패치는 보안 경계를 여는 것이므로). 이미 걸린 파일에 다시 돌려도 결과가 같다.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const RENDERER = "apps/docs/src/renderer";
const TESTS = "packages/docx-engine/tests";

/** @type {{ file: string, why: string, edits: { find: string, replace: string, count: number }[], prepend?: string }[]} */
export const PATCHES = [
  // ── 시험 자료: 1.0.0 공개 전 점검에서 외부 문서 묶음의 그림·실제 연락처를 자체 생성 자료로 바꿨다 (scripts/generate-public-test-fixtures.mjs)
  {
    file: `${TESTS}/metafile-render.test.ts`,
    why: "외부 문서 묶음에서 온 그림 대신 자체 생성 도형 자료를 쓴다",
    edits: [
      {
        find:
          " * Replay-level regression tests for the vendored emf-converter, driven by real\n * metafile bytes from the POI corpus:\n *  - wrench.emf (61_VariousPictures): SETWINDOWEXTEX/SETVIEWPORTEXTEX mapping\n *    with a non-zero, negative-Y rclBounds origin — used to draw fully\n *    off-canvas (blank image).\n *  - ole-icon.wmf (91_drawing): OLE preview icon drawn with two\n *    META_DIBSTRETCHBLT records (AND mask + XOR color) — used to be dropped.\n",
        replace:
          " * Modified by CoreDotToday (2026): replace external corpus artwork with\n * original geometric fixtures from scripts/generate-public-test-fixtures.mjs.\n * These preserve window/viewport mapping, bitmap mask/XOR, alpha-channel and\n * centered-caption regression triggers without third-party icon artwork.\n",
        count: 1,
      },
      { find: "wrench.emf", replace: "mapping-grid.emf", count: 3 },
      { find: "ole-icon.wmf", replace: "mask-xor.wmf", count: 4 },
      { find: "w-icon.emf", replace: "alpha-square.emf", count: 2 },
      { find: "ole-caption.emf", replace: "centered-caption.emf", count: 2 },
      { find: "    expect(texts).toContain('Документ-в-докуме')\n    expect(texts).toContain('нте')\n", replace: "    expect(texts).toContain('coredotdocs')\n", count: 1 },
    ],
  },
  {
    file: `${TESTS}/ole-embed-preview.test.ts`,
    why: "외부 문서 묶음에서 온 그림 대신 자체 생성 도형 자료를 쓴다",
    edits: [
      { find: "ole-caption.emf", replace: "centered-caption.emf", count: 3 },
      { find: "ole-icon.wmf", replace: "mask-xor.wmf", count: 1 },
    ],
  },
  {
    file: `${TESTS}/field-display.test.ts`,
    why: "실제 도메인·전자우편 주소 대신 example.invalid 합성 값을 쓴다",
    edits: [
      { find: ").replace('creativets.org', 'ph.hussam@gmail.com')", replace: ").replace('<w:t>example.invalid</w:t>', '<w:t>fixture@example.invalid</w:t>')", count: 1 },
      { find: "ph.hussam@gmail.com", replace: "fixture@example.invalid", count: 2 },
      { find: "creativets.org", replace: "example.invalid", count: 7 },
    ],
  },
  {
    file: `${TESTS}/merge-field.test.ts`,
    why: "전자우편 주소를 example.invalid 합성 값으로 쓴다",
    edits: [{ find: "mailto:a@b.test", replace: "mailto:fixture@example.invalid", count: 2 }],
  },
  // ── 편집기: 문서가 가리키는 외부 그림을 화면에 그릴 때 네트워크 요청을 내지 않는다 (editor/image-source.ts, 1.0.0 보안 보강)
  {
    file: `${RENDERER}/editor/extensions.ts`,
    why: "외부 그림 차단: 그림 src·그림 글머리표를 image-source로 거른다",
    prepend: "import { imageSourceAttrs, safeImageSource } from './image-source'\n",
    edits: [
      { find: "      src: String(node.attrs.dataUrl),", replace: "      ...imageSourceAttrs(node.attrs.dataUrl),", count: 1 },
      { find: '--li-marker-pic:url("${marker.picBulletSrc}")', replace: '--li-marker-pic:url("${safeImageSource(marker.picBulletSrc)}")', count: 2 },
      { find: "['img', { src: s.imageDataUrl, class: 'doc-diagram-img'", replace: "['img', { ...imageSourceAttrs(s.imageDataUrl), class: 'doc-diagram-img'", count: 1 },
      { find: "      src: String(imageDataUrl),", replace: "      ...imageSourceAttrs(imageDataUrl),", count: 1 },
      { find: "['img', { src: String(imageDataUrl), class: 'doc-ole-img'", replace: "['img', { ...imageSourceAttrs(imageDataUrl), class: 'doc-ole-img'", count: 1 },
    ],
  },
  {
    file: `${RENDERER}/editor/hf-dom.ts`,
    why: "외부 그림 차단: 머리말·꼬리말 그림",
    prepend: "import { imageSourceAttrs } from './image-source'\n",
    edits: [
      {
        find: "  im.src = img.dataUrl\n  im.alt = ''\n",
        replace: "  for (const [key, value] of Object.entries(imageSourceAttrs(img.dataUrl))) im.setAttribute(key, value)\n  if (!im.alt) im.alt = ''\n",
        count: 1,
      },
    ],
  },
  {
    file: `${RENDERER}/editor/protected-render.ts`,
    why: "외부 그림 차단: 보호 구역의 그림과 그림 채우기",
    prepend: "import { imageSourceAttrs, safeImageSource } from './image-source'\n",
    edits: [
      { find: 'background-image:url("${box.fillImageDataUrl}");', replace: 'background-image:url("${safeImageSource(box.fillImageDataUrl)}");', count: 1 },
      { find: "{ class: 'doc-inline-img', src: run.image.dataUrl }", replace: "{ class: 'doc-inline-img', ...imageSourceAttrs(run.image.dataUrl) }", count: 1 },
    ],
  },
];

const count = (text, needle) => text.split(needle).length - 1;

/**
 * 패치를 건다. 돌려주는 값은 바꾼 자리 수. 이미 걸린 파일은 그대로 둔다.
 * @param {string} dest third_party/genoffice-docx 절대 경로
 */
export function applyPatches(dest) {
  let total = 0;
  const problems = [];
  for (const patch of PATCHES) {
    const file = path.join(dest, patch.file);
    let text = readFileSync(file, "utf8");
    const before = text;
    for (const edit of patch.edits) {
      const found = count(text, edit.find);
      if (found === edit.count) {
        text = text.split(edit.find).join(edit.replace);
        total += found;
      } else if (!(found === 0 && count(text, edit.replace) >= edit.count)) {
        problems.push(`${patch.file}: "${edit.find.slice(0, 70).replace(/\n/g, "\\n")}" — ${edit.count}번이어야 하는데 ${found}번 (${patch.why})`);
      }
    }
    if (patch.prepend && !text.startsWith(patch.prepend)) text = patch.prepend + text;
    if (text !== before) writeFileSync(file, text);
  }
  if (problems.length) throw new Error("로컬 패치가 어긋났습니다 (상위 코드가 바뀜 — 패치를 다시 맞추세요):\n  " + problems.join("\n  "));
  return total;
}

/**
 * 패치가 모두 걸려 있는지 본다 (scripts/check-third-party.mjs가 부른다): 찾는 글이 남아 있지 않고 바꾼 글이 있어야 한다.
 * @param {string} dest third_party/genoffice-docx 절대 경로
 * @returns {string[]} 문제 목록 (없으면 빈 배열)
 */
export function verifyPatches(dest) {
  const problems = [];
  for (const patch of PATCHES) {
    const text = readFileSync(path.join(dest, patch.file), "utf8");
    if (patch.prepend && !text.startsWith(patch.prepend)) problems.push(`${patch.file}: 머리의 가져오기 줄이 없습니다 (${patch.why})`);
    for (const edit of patch.edits) {
      const label = edit.find.slice(0, 60).replace(/\n/g, "\\n");
      if (count(text, edit.find) > 0) problems.push(`${patch.file}: 패치 전 글이 남아 있습니다 "${label}" (${patch.why})`);
      else if (count(text, edit.replace) < edit.count) problems.push(`${patch.file}: 패치한 글이 ${edit.count}곳보다 적습니다 "${label}" (${patch.why})`);
    }
  }
  return problems;
}
