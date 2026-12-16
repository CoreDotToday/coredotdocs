// HWPX 파일의 미리보기 그림(Preview/PrvImage.png) — 탐색기 축소판이 읽는 첫 쪽 그림 — 을 지금 첫 쪽으로 바꾼다.
//
// 서버는 리비전을 받을 때 미리보기 글을 지금 본문에서 다시 뽑고, 고치기 전 첫 쪽을 찍은 그림은 비운다(backend/app/engine/preview.py):
// 편집기 엔진이 연 파일의 미리보기를 그대로 다시 써 넣어, 지운 내용이 파일에 남기 때문이다. 서버에는 쪽을 그릴 화면이 없으므로
// 그림은 파일을 디스크에 쓰는 이쪽에서 편집기가 그린 첫 쪽으로 채운다. 못 그리면 비운 채로 둔다 — 낡은 그림보다 빈 그림이 낫다.
import JSZip from "jszip";

export const PREVIEW_IMAGE = "Preview/PrvImage.png";
/** 한글이 남기는 미리보기 그림의 크기 (724 × 1024 안쪽) */
const MAX_WIDTH = 724;
const MAX_HEIGHT = 1024;
const MAX_BYTES = 4 * 1024 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export type Rasterize = (svg: string) => Promise<Uint8Array | null>;

function isPng(bytes: Uint8Array): boolean {
  return bytes.length > PNG_SIGNATURE.length && PNG_SIGNATURE.every((b, i) => bytes[i] === b);
}

/** 쪽 SVG → PNG (화면이 있는 곳에서만). 그리지 못하면 null. */
export async function rasterizePageSvg(svg: string): Promise<Uint8Array | null> {
  if (typeof document === "undefined" || typeof Image === "undefined") return null;
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  try {
    const img = new Image();
    img.decoding = "async";
    img.src = url;
    await img.decode();
    if (!img.naturalWidth || !img.naturalHeight) return null;
    const scale = Math.min(MAX_WIDTH / img.naturalWidth, MAX_HEIGHT / img.naturalHeight, 1);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
  } catch {
    return null; // 그릴 수 없는 SVG·오염된 캔버스: 빈 그림으로 둔다
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * 첫 쪽 그림을 바꾼 HWPX 사본. 그림 부분이 없거나, 그리지 못했거나, 바꾼 결과가 원본과 그림 말고도 달라졌으면 받은 바이트를 그대로 돌려준다
 * (저장 경로에서 부르므로 어떤 실패도 파일을 망가뜨리지 않아야 한다).
 */
export async function withPagePreview(bytes: Uint8Array, firstPageSvg: () => Promise<string>, rasterize: Rasterize = rasterizePageSvg): Promise<Uint8Array> {
  try {
    const zip = await JSZip.loadAsync(bytes);
    if (!zip.file(PREVIEW_IMAGE)) return bytes;
    const png = await rasterize(await firstPageSvg());
    if (!png || !isPng(png) || png.length > MAX_BYTES) return bytes;
    const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir);
    const before = new Map<string, Uint8Array>();
    for (const name of names) before.set(name, await zip.files[name].async("uint8array"));
    // 같은 순서로 새 패키지를 짠다: mimetype은 맨 앞에 압축 없이(HWPX·OCF 규칙), 나머지는 deflate
    const out = new JSZip();
    for (const name of names) out.file(name, name === PREVIEW_IMAGE ? png : before.get(name)!, { compression: name === "mimetype" ? "STORE" : "DEFLATE", createFolders: false });
    const next = await out.generateAsync({ type: "uint8array", compression: "DEFLATE" });
    // 다시 읽어 확인한다: 항목이 같고, 그림 말고는 내용이 그대로여야 한다
    const check = await JSZip.loadAsync(next);
    const after = Object.keys(check.files).filter((n) => !check.files[n].dir);
    if (after.length !== names.length || after.some((n, i) => n !== names[i])) return bytes;
    for (const name of names) {
      const got = await check.files[name].async("uint8array");
      const want = name === PREVIEW_IMAGE ? png : before.get(name)!;
      if (got.length !== want.length || got.some((b, i) => b !== want[i])) return bytes;
    }
    return next;
  } catch {
    return bytes;
  }
}

export type HwpVerify = { recovered?: boolean; pageCountBefore?: number; pageCountAfter?: number };

/**
 * HWP로 쓴 결과를 믿어도 되는가. 편집기가 다시 읽은 쪽수가 화면의 쪽수와 같으면 다시 읽기에 성공했는지만 본다.
 * 쪽수가 다르면 그것만으로는 파일의 잘못이 아니다 — 엔진은 고치는 중인 문서와 새로 연 파일을 조금 다른 규칙으로 조판한다(쪽에 걸친 표 행 등).
 * 그때는 문서를 HWP와 HWPX 두 가지로 쓰고 각각 다시 열어, 쪽수가 서로 같고 구역 수·글이 지금 문서와 같은지 본다(`compare`).
 */
export async function hwpReadbackValid(verify: HwpVerify, compare?: () => boolean | Promise<boolean>): Promise<boolean> {
  const { recovered, pageCountBefore, pageCountAfter } = verify;
  if (!Number.isInteger(pageCountBefore) || !Number.isInteger(pageCountAfter) || (pageCountAfter as number) < 1) return false;
  if (pageCountBefore === pageCountAfter) return recovered === true;
  if (!compare) return false;
  try {
    return (await compare()) === true;
  } catch {
    return false;
  }
}
