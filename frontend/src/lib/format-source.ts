// 서식 막대(FormatBar)가 편집기 종류를 가리지 않게 하는 인터페이스. HWPX는 rhwp-studio(studio.ts의 studioFormatSource),
// DOCX는 Tiptap 편집기(docx-editor.ts의 docxFormatSource)가 구현한다. 값의 단위는 스튜디오 문맥을 따른다(글자 크기 pt×100, 줄 간격 %).
import type { StudioContext } from "./studio";

export type CharMods = { fontName?: string; fontSizePt?: number; textColor?: string; shadeColor?: string };
export type ParaMods = { alignment?: "left" | "center" | "right" | "justify" | "distribute"; lineSpacing?: number };
export type ToggleKind = "bold" | "italic" | "underline" | "strikethrough";
/** 고른 그림의 배치(글과 어울리는 방식)와 크기. 막대는 `read()`의 `picture`가 있을 때만 그림 묶음을 보인다 */
export type PictureWrap = "inline" | "topBottom" | "square-left" | "square-right" | "behind" | "front";
export type PictureState = { wrap: PictureWrap; widthMm: number; heightMm: number };
export type PictureMods = { wrap?: PictureWrap; widthMm?: number };

export type FormatSource = {
  /** 편집기가 바뀌면 달라지는 표식 — 막대가 옛 상태를 버리는 기준 */
  id: string;
  read(): Promise<StudioContext>;
  setChar(mods: CharMods): Promise<void>;
  setPara(mods: ParaMods): Promise<void>;
  toggle(kind: ToggleKind): Promise<void>;
  align(a: "left" | "center" | "right" | "justify"): Promise<void>;
  zoom(pct: number): Promise<void>;
  /** 고른 그림의 배치·크기 바꾸기 (Word 편집기). 한글 편집기는 그림을 오른쪽 단추 → 개체 속성으로 고친다 */
  setPicture?(mods: PictureMods): Promise<void>;
  /** 설치 글꼴 감지(웹판은 사용자 동작 안에서만 허락을 묻는다). 없으면 막대가 그 항목을 보이지 않는다 */
  detectFonts?(force: boolean): Promise<void>;
};
