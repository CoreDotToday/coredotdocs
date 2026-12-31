// Word 문서의 그림 고치기: 크기와 배치(글과 어울리는 방식).
//
// 편집기는 그림을 두 가지로 들고 있다.
//  - 문단 안 그림(docInlineImage): 글과 함께 있거나 혼자 줄 안에 있는 그림. 원본 drawing XML(`xml` 속성)을 들고 있고 저장은 그 XML을
//    그대로 쓴다. 줄 안 그림의 크기만 저장 때 XML에 옮겨 적는다 — 떠 있는 그림(wp:anchor)의 크기와, 모든 그림의 배치는 XML을 직접 고쳐야
//    저장된다. 그래서 속성을 바꿀 때 XML도 함께 고치고(엔진의 함수로), 화면에 쓰이는 속성(wrap·offset…)을 그 XML에서 다시 읽어 맞춘다:
//    저장한 파일을 다시 열었을 때와 같은 값이 되어야 화면이 달라지지 않는다.
//  - 그림 블록(docProtected, blockType "image"): 문단에 혼자 떠 있는 그림을 파일에서 읽으면 이것이 된다. 속성(imageWrap·imageWidthPx…)만
//    바꾸면 저장이 원본과 견주어 XML을 고친다.
import { Extension, type Editor } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { NodeSelection, Plugin, PluginKey } from "@tiptap/pm/state";
import { drawingWrapOf, withDrawingWrap, type DrawingWrap } from "./docx-engine";

import type { PictureMods, PictureState, PictureWrap } from "./format-source";

/** 서식 막대가 고르는 배치(PictureWrap). 엔진의 빽빽하게(tight)·뚫고(through)는 어울림으로 읽는다. */

export const PICTURE_WRAPS: { id: PictureWrap; label: string; title: string }[] = [
  { id: "inline", label: "글자처럼", title: "글자처럼 취급 — 글 줄 안에 놓는다" },
  { id: "topBottom", label: "자리 차지", title: "자리 차지 — 그림 위아래로만 글이 놓인다" },
  { id: "square-left", label: "어울림(그림 왼쪽)", title: "어울림 — 그림을 왼쪽에 두고 글이 오른쪽으로 흐른다" },
  { id: "square-right", label: "어울림(그림 오른쪽)", title: "어울림 — 그림을 오른쪽에 두고 글이 왼쪽으로 흐른다" },
  { id: "behind", label: "글 뒤로", title: "글 뒤로 — 글이 그림 위에 겹쳐 놓인다" },
  { id: "front", label: "글 앞으로", title: "글 앞으로 — 그림이 글 위에 겹쳐 놓인다" },
];

const PX_PER_MM = 96 / 25.4;
const EMU_PER_PX = 9525;
const NODE = "docInlineImage";

const round2 = (v: number) => Math.round(v * 100) / 100;

function wrapForBar(wrap: DrawingWrap | null): PictureWrap {
  if (!wrap) return "inline";
  if (wrap === "topBottom" || wrap === "behind" || wrap === "front") return wrap;
  return wrap.endsWith("-right") ? "square-right" : "square-left";
}

/** drawing XML이 적은 그림 크기(px). 적혀 있지 않으면 null. */
export function drawingSizePx(xml: string): { widthPx: number; heightPx: number } | null {
  const m = /<wp:extent\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/.exec(xml);
  return m ? { widthPx: Number(m[1]) / EMU_PER_PX, heightPx: Number(m[2]) / EMU_PER_PX } : null;
}

/** drawing XML의 크기를 바꾼다: wp:extent와 그림 자신의 a:ext. 이미 그 크기면 XML을 그대로 돌려준다(손대지 않은 그림은 바이트가 같다). */
export function drawingWithSize(xml: string, widthPx: number, heightPx: number): string {
  if (!(widthPx > 0) || !(heightPx > 0)) return xml;
  const now = drawingSizePx(xml);
  if (!now || (round2(now.widthPx) === round2(widthPx) && round2(now.heightPx) === round2(heightPx))) return xml;
  const cx = Math.max(1, Math.round(widthPx * EMU_PER_PX));
  const cy = Math.max(1, Math.round(heightPx * EMU_PER_PX));
  const sized = (tag: string) => tag.replace(/\bcx="\d+"/, `cx="${cx}"`).replace(/\bcy="\d+"/, `cy="${cy}"`);
  let out = xml.replace(/<wp:extent\b[^>]*>/, sized);
  const shape = /<pic:spPr[\s>][\s\S]*?<\/pic:spPr>/.exec(out);
  if (shape) out = out.replace(shape[0], shape[0].replace(/<a:ext\b[^>]*>/, sized));
  return out;
}

/** 화면이 쓰는 배치 속성을 drawing XML에서 읽는다 — 파일을 열 때 엔진이 주는 값과 같은 셈이다. */
export function drawingLayoutAttrs(xml: string): Record<string, string | number | null> {
  const wrap = drawingWrapOf(xml);
  const none = { wrap: null, offsetXEmu: null, offsetYEmu: null, relV: null, relH: null, wrapDistTopEmu: null, wrapDistBottomEmu: null, wrapDistLeftEmu: null, wrapDistRightEmu: null };
  if (!wrap) return none;
  const anchor = /<wp:anchor[^>]*>/.exec(xml)?.[0] ?? "";
  const dist = (name: string) => {
    const v = Number(new RegExp(`\\b${name}\\s*=\\s*["'](\\d+)["']`).exec(anchor)?.[1] ?? NaN);
    return Number.isFinite(v) ? v : null;
  };
  const offset = (axis: "H" | "V") => {
    const body = new RegExp(`<wp:position${axis}[^>]*>([\\s\\S]*?)</wp:position${axis}>`).exec(xml)?.[1] ?? "";
    const v = /<wp:posOffset>(-?\d+)<\/wp:posOffset>/.exec(body)?.[1];
    return v === undefined ? null : parseInt(v, 10);
  };
  return { ...none, wrap, offsetXEmu: offset("H"), offsetYEmu: offset("V"), wrapDistTopEmu: dist("distT"), wrapDistBottomEmu: dist("distB"), wrapDistLeftEmu: dist("distL"), wrapDistRightEmu: dist("distR") };
}

const BLOCK = "docProtected";

function selectedPicture(editor: Editor): { pos: number; node: PmNode; block: boolean } | null {
  const sel = editor.state.selection;
  if (!(sel instanceof NodeSelection)) return null;
  const { attrs } = sel.node;
  if (sel.node.type.name === BLOCK) {
    // 그림 블록: 크기를 아는 그림 하나짜리만 (도형·차트·묶음은 다른 블록 종류다)
    return attrs.blockType === "image" && Number(attrs.imageWidthPx) > 0 && Number(attrs.imageHeightPx) > 0 ? { pos: sel.from, node: sel.node, block: true } : null;
  }
  if (sel.node.type.name !== NODE) return null;
  // 가로선(rule)과 XML이 없는 것(아직 저장 전인 새 그림은 XML을 저장 때 만든다)은 여기서 고치지 않는다
  if (attrs.rule || !attrs.dataUrl || !attrs.xml || !/<wp:(?:inline|anchor)[\s>]/.test(String(attrs.xml))) return null;
  return { pos: sel.from, node: sel.node, block: false };
}

/** 지금 고른 그림의 크기와 배치. 그림을 고르지 않았으면 null. */
export function docxSelectedPicture(editor: Editor): PictureState | null {
  const pic = selectedPicture(editor);
  if (!pic) return null;
  if (pic.block) {
    const { imageWrap, imageWidthPx, imageHeightPx } = pic.node.attrs;
    return { wrap: wrapForBar((imageWrap as DrawingWrap | null) ?? null), widthMm: round2(Number(imageWidthPx) / PX_PER_MM), heightMm: round2(Number(imageHeightPx) / PX_PER_MM) };
  }
  const size = drawingSizePx(String(pic.node.attrs.xml));
  const widthPx = Number(pic.node.attrs.widthPx) || size?.widthPx || 0;
  const heightPx = Number(pic.node.attrs.heightPx) || size?.heightPx || 0;
  return { wrap: wrapForBar(drawingWrapOf(String(pic.node.attrs.xml))), widthMm: round2(widthPx / PX_PER_MM), heightMm: round2(heightPx / PX_PER_MM) };
}

/** 고른 그림의 크기(너비를 주면 높이는 비율대로)·배치를 바꾼다. 실행 취소 한 단계. 그림을 고르지 않았거나 바뀌는 것이 없으면 거짓. */
export function docxSetPicture(editor: Editor, mods: PictureMods): boolean {
  const pic = selectedPicture(editor);
  if (!pic) return false;
  const { attrs } = pic.node;
  if (pic.block) {
    const next: Record<string, unknown> = { ...attrs };
    const w = Number(attrs.imageWidthPx);
    const h = Number(attrs.imageHeightPx);
    if (mods.widthMm !== undefined && mods.widthMm > 0) {
      next.imageWidthPx = round2(mods.widthMm * PX_PER_MM);
      next.imageHeightPx = round2((h * Number(next.imageWidthPx)) / w);
    }
    if (mods.wrap !== undefined && mods.wrap !== wrapForBar((attrs.imageWrap as DrawingWrap | null) ?? null)) {
      next.imageWrap = mods.wrap === "inline" ? null : mods.wrap;
      // 새 배치는 그 배치가 정하는 쪽의 문단 머리에 놓는다: 옛 자리(끌어 옮긴 값·쪽 기준 자리)는 버린다
      for (const k of ["imageOffsetXEmu", "imageOffsetYEmu", "imagePosH", "imagePosV", "imageRelV", "imageRelH"]) if (k in attrs) next[k] = null;
    }
    if (JSON.stringify(next) === JSON.stringify(attrs)) return false;
    editor.view.dispatch(editor.state.tr.setNodeMarkup(pic.pos, undefined, next));
    if (!(editor.state.selection instanceof NodeSelection && editor.state.selection.from === pic.pos) && editor.state.doc.nodeAt(pic.pos)?.type.name === BLOCK) {
      editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, pic.pos)).setMeta("addToHistory", false));
    }
    return true;
  }
  let xml = String(attrs.xml);
  let widthPx = Number(attrs.widthPx) || drawingSizePx(xml)?.widthPx || 0;
  let heightPx = Number(attrs.heightPx) || drawingSizePx(xml)?.heightPx || 0;
  if (mods.widthMm !== undefined && mods.widthMm > 0 && widthPx > 0 && heightPx > 0) {
    const next = mods.widthMm * PX_PER_MM;
    heightPx = round2((heightPx * next) / widthPx);
    widthPx = round2(next);
    xml = drawingWithSize(xml, widthPx, heightPx);
  }
  if (mods.wrap !== undefined && mods.wrap !== wrapForBar(drawingWrapOf(xml))) xml = withDrawingWrap(xml, mods.wrap === "inline" ? null : mods.wrap);
  const next = { ...attrs, xml, widthPx: widthPx || attrs.widthPx, heightPx: heightPx || attrs.heightPx, ...drawingLayoutAttrs(xml) };
  if (JSON.stringify(next) === JSON.stringify(attrs)) return false;
  const tr = editor.state.tr.setNodeMarkup(pic.pos, undefined, next);
  tr.setSelection(NodeSelection.create(tr.doc, pic.pos)); // 그림을 고른 채로 둔다 (막대가 이어서 읽는다)
  editor.view.dispatch(tr);
  // 편집기의 다른 플러그인이 속성 변경 뒤 선택을 글 캐럿으로 되돌린다 — 그림을 다시 고른다
  const sel = editor.state.selection;
  if (!(sel instanceof NodeSelection && sel.from === pic.pos) && editor.state.doc.nodeAt(pic.pos)?.type.name === NODE) {
    editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, pic.pos)).setMeta("addToHistory", false));
  }
  return true;
}

/**
 * 떠 있는 그림의 모서리를 끌어 바꾼 크기를 XML에도 적는다.
 * 편집기의 크기 조절은 widthPx·heightPx 속성만 바꾸고, 저장은 줄 안 그림에만 그 크기를 XML로 옮긴다 — 떠 있는 그림은 화면에서만 커졌다가
 * 저장하면 원래 크기로 돌아간다. 문서가 바뀐 뒤 그런 그림의 XML을 속성에 맞춘다(같은 실행 취소 단계에 묶인다).
 */
export const KeepFloatingPictureSize = Extension.create({
  name: "cddKeepFloatingPictureSize",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("cddKeepFloatingPictureSize"),
        appendTransaction(transactions, _old, state) {
          if (!transactions.some((t) => t.docChanged)) return null;
          let tr = null as ReturnType<typeof state.tr.setNodeMarkup> | null;
          state.doc.descendants((node, pos) => {
            if (node.type.name !== NODE) return node.childCount > 0;
            const xml = String(node.attrs.xml ?? "");
            const w = Number(node.attrs.widthPx);
            const h = Number(node.attrs.heightPx);
            if (!/<wp:anchor[\s>]/.test(xml) || node.attrs.rule || !(w > 0) || !(h > 0)) return false;
            const sized = drawingWithSize(xml, w, h);
            if (sized !== xml) tr = (tr ?? state.tr).setNodeMarkup(pos, undefined, { ...node.attrs, xml: sized });
            return false;
          });
          return tr;
        },
      }),
    ];
  },
});

/** 눌린 자리가 글자 위인가 (그 자리의 글자 상자가 점을 담는다) */
function onText(x: number, y: number): boolean {
  const range = document.caretRangeFromPoint?.(x, y);
  const node = range?.startContainer;
  if (!range || !node || node.nodeType !== Node.TEXT_NODE) return false;
  const text = node as Text;
  for (const at of [range.startOffset - 1, range.startOffset]) {
    if (at < 0 || at >= text.length) continue;
    const probe = document.createRange();
    probe.setStart(text, at);
    probe.setEnd(text, at + 1);
    for (const r of probe.getClientRects()) if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return true;
  }
  return false;
}

/** 글 뒤·글 앞 그림을 이만큼(화면 px) 넘게 끌어야 옮기기로 본다 — 그보다 적으면 고르기만 한다 */
const DRAG_START_PX = 4;

/**
 * 글 뒤·글 앞에 놓인 그림을 `dxPx`, `dyPx`(문서 px)만큼 옮긴다: 자리를 단 왼쪽·문단 위에서 잰 값으로 XML에 적는다. 실행 취소 한 단계.
 * 쪽·여백 기준으로 놓였던 그림은 화면의 지금 자리(`fromPx`: 그림을 담은 문단에서 잰 px)에서 옮긴 자리를 적는다.
 */
export function docxMovePicture(editor: Editor, pos: number, dxPx: number, dyPx: number, fromPx?: { x: number; y: number }): boolean {
  const node = editor.state.doc.nodeAt(pos);
  if (!node || node.type.name !== NODE) return false;
  const xml = String(node.attrs.xml ?? "");
  const wrap = drawingWrapOf(xml);
  if (wrap !== "front" && wrap !== "behind") return false;
  const pageBased = !!node.attrs.relV || !!node.attrs.relH;
  const x0 = pageBased && fromPx ? fromPx.x * EMU_PER_PX : Number(node.attrs.offsetXEmu ?? 0);
  const y0 = pageBased && fromPx ? fromPx.y * EMU_PER_PX : Number(node.attrs.offsetYEmu ?? 0);
  const moved = withDrawingWrap(xml, wrap, { xEmu: Math.round(x0 + dxPx * EMU_PER_PX), yEmu: Math.round(y0 + dyPx * EMU_PER_PX) });
  if (moved === xml) return false;
  editor.view.dispatch(editor.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, xml: moved, ...drawingLayoutAttrs(moved) }));
  if (editor.state.doc.nodeAt(pos)?.type.name === NODE) editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, pos)).setMeta("addToHistory", false));
  return true;
}

/**
 * 글 뒤·글 앞에 놓인 그림을 눌러 고르고, 끌어서 옮길 수 있게 한다.
 * 그런 그림은 문단 위에 겹쳐 놓인 덮개라서 누르면 그 자리의 문단이 받는다 — 한번 그렇게 보내면 다시 고를 길도 옮길 길도 없다.
 * 글 앞 그림은 그림 안 어디를 눌러도, 글 뒤 그림은 글자가 아닌 곳을 누르면 그림을 고른다 (글 뒤 그림 위의 글자를 누르면 평소처럼 캐럿이 놓인다).
 * 고른 채로 끌면 그림이 따라오고, 놓으면 그 자리가 문서에 적힌다.
 */
export const PickPictureBehindText = Extension.create({
  name: "cddPickPictureBehindText",
  addProseMirrorPlugins() {
    const editor = this.editor;
    return [
      new Plugin({
        key: new PluginKey("cddPickPictureBehindText"),
        props: {
          handleDOMEvents: {
            mousedown(view, event) {
              if (event.button !== 0 || event.shiftKey) return false;
              // 크기 조절 손잡이는 편집기의 것이 받는다
              if (event.target instanceof Element && event.target.closest('[class*="resize-handle"]')) return false;
              const { clientX: x, clientY: y } = event;
              for (const img of view.dom.querySelectorAll<HTMLImageElement>(".doc-inline-img-anchor img.doc-inline-img")) {
                const r = img.getBoundingClientRect();
                if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
                if (img.classList.contains("doc-inline-img--behind") && onText(x, y)) return false;
                let pos: number;
                try {
                  pos = view.posAtDOM(img, 0);
                } catch {
                  return false;
                }
                if (view.state.doc.nodeAt(pos)?.type.name !== NODE) return false;
                event.preventDefault();
                view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, pos)));
                view.focus();
                if (!view.editable) return true;
                // 끌어 옮기기: 화면 배율(CSS zoom)만큼 나눠 문서 px로 센다
                const zoom = view.dom.offsetWidth > 0 ? view.dom.getBoundingClientRect().width / view.dom.offsetWidth || 1 : 1;
                const host = img.closest("p")?.getBoundingClientRect();
                const from = host ? { x: (r.left - host.left) / zoom, y: (r.top - host.top) / zoom } : undefined;
                let dragging = false;
                const onMove = (e: MouseEvent) => {
                  const dx = e.clientX - x;
                  const dy = e.clientY - y;
                  if (!dragging && Math.hypot(dx, dy) < DRAG_START_PX) return;
                  dragging = true;
                  img.style.translate = `${dx / zoom}px ${dy / zoom}px`; // 놓을 때까지 그림만 따라온다
                };
                const onUp = (e: MouseEvent) => {
                  window.removeEventListener("mousemove", onMove);
                  window.removeEventListener("mouseup", onUp);
                  img.style.translate = "";
                  if (dragging) docxMovePicture(editor, pos, (e.clientX - x) / zoom, (e.clientY - y) / zoom, from);
                };
                window.addEventListener("mousemove", onMove);
                window.addEventListener("mouseup", onUp);
                return true;
              }
              return false;
            },
          },
        },
      }),
    ];
  },
});
