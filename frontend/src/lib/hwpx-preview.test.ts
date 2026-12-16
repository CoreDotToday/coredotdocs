// @vitest-environment node
// HWPX 미리보기 그림 바꾸기와 HWP 다시 읽기 판정.
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { hwpReadbackValid, PREVIEW_IMAGE, withPagePreview } from "./hwpx-preview";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);
const BLANK = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);

async function hwpx(withImage = true): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file("mimetype", "application/hwp+zip", { compression: "STORE" });
  zip.file("version.xml", "<v/>");
  zip.file("Contents/section0.xml", "<sec>" + "본문 ".repeat(500) + "</sec>");
  zip.file("Preview/PrvText.txt", "본문");
  if (withImage) zip.file(PREVIEW_IMAGE, BLANK);
  zip.file("META-INF/container.xml", "<c/>");
  return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
}

/** zip 안의 순서대로 [이름, 압축 방식] — 로컬 헤더를 직접 읽는다 (mimetype이 맨 앞·무압축인지는 JSZip이 감춘다). */
function localEntries(bytes: Uint8Array): [string, number][] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: [string, number][] = [];
  let at = 0;
  while (at + 30 <= bytes.length && view.getUint32(at, true) === 0x04034b50) {
    const method = view.getUint16(at + 8, true);
    const size = view.getUint32(at + 18, true);
    const nameLen = view.getUint16(at + 26, true);
    const extraLen = view.getUint16(at + 28, true);
    out.push([new TextDecoder().decode(bytes.subarray(at + 30, at + 30 + nameLen)), method]);
    at += 30 + nameLen + extraLen + size;
  }
  return out;
}

describe("withPagePreview", () => {
  it("미리보기 그림만 바꾸고 다른 항목·순서·mimetype 규칙은 그대로 둔다", async () => {
    const source = await hwpx();
    const out = await withPagePreview(source, async () => "<svg/>", async () => PNG);
    expect(out).not.toBe(source);
    const a = await JSZip.loadAsync(source);
    const b = await JSZip.loadAsync(out);
    const names = Object.keys(a.files).filter((n) => !a.files[n].dir); // 폴더 항목은 내용이 없다: 새 패키지에는 넣지 않는다
    expect(Object.keys(b.files)).toEqual(names);
    expect(await b.file(PREVIEW_IMAGE)!.async("uint8array")).toEqual(PNG);
    for (const name of names) {
      if (name !== PREVIEW_IMAGE) expect(await b.file(name)!.async("string")).toBe(await a.file(name)!.async("string"));
    }
    const entries = localEntries(out);
    expect(entries[0]).toEqual(["mimetype", 0]); // 맨 앞, 압축 없음
    expect(entries.map(([name]) => name)).toEqual(names);
    expect(entries.find(([name]) => name === "Contents/section0.xml")![1]).toBe(8); // deflate
  });

  it("그림 부분이 없거나 그리지 못하면 받은 바이트를 그대로 돌려준다", async () => {
    const noImage = await hwpx(false);
    expect(await withPagePreview(noImage, async () => "<svg/>", async () => PNG)).toBe(noImage);
    const source = await hwpx();
    expect(await withPagePreview(source, async () => "<svg/>", async () => null)).toBe(source);
    expect(await withPagePreview(source, async () => "<svg/>", async () => new Uint8Array([1, 2, 3]))).toBe(source); // PNG가 아니다
    expect(await withPagePreview(source, async () => { throw new Error("쪽을 그리지 못함"); }, async () => PNG)).toBe(source);
    const notZip = new Uint8Array([1, 2, 3, 4]);
    expect(await withPagePreview(notZip, async () => "<svg/>", async () => PNG)).toBe(notZip);
  });

  it("화면이 없는 곳(기본 그리기)에서는 바꾸지 않는다", async () => {
    const source = await hwpx();
    expect(await withPagePreview(source, async () => "<svg/>")).toBe(source);
  });
});

describe("hwpReadbackValid", () => {
  it("쪽수가 같으면 다시 읽기에 성공했는지만 본다", async () => {
    expect(await hwpReadbackValid({ recovered: true, pageCountBefore: 3, pageCountAfter: 3 })).toBe(true);
    expect(await hwpReadbackValid({ recovered: false, pageCountBefore: 3, pageCountAfter: 3 })).toBe(false);
    let asked = 0;
    expect(await hwpReadbackValid({ recovered: true, pageCountBefore: 3, pageCountAfter: 3 }, () => { asked += 1; return false; })).toBe(true);
    expect(asked).toBe(0);
  });

  it("쪽수가 다르면 두 사본 대조가 맞을 때만 받아들인다", async () => {
    const differs = { recovered: true, pageCountBefore: 3, pageCountAfter: 4 };
    expect(await hwpReadbackValid(differs)).toBe(false); // 대조할 방법이 없으면 거절 (예전과 같다)
    expect(await hwpReadbackValid(differs, () => true)).toBe(true);
    expect(await hwpReadbackValid(differs, async () => false)).toBe(false);
    expect(await hwpReadbackValid(differs, async () => { throw new Error("플러그인 없음"); })).toBe(false);
    expect(await hwpReadbackValid(differs, () => "yes" as unknown as boolean)).toBe(false);
  });

  it("쪽수를 읽지 못했으면 거절한다", async () => {
    expect(await hwpReadbackValid({ recovered: true }, () => true)).toBe(false);
    expect(await hwpReadbackValid({ recovered: true, pageCountBefore: 1, pageCountAfter: 0 }, () => true)).toBe(false);
    expect(await hwpReadbackValid({ recovered: true, pageCountBefore: 1.5, pageCountAfter: 2 }, () => true)).toBe(false);
  });
});
