// 저장한 파일의 미리보기 사본(Preview/PrvText.txt·PrvImage.png, HWP의 PrvText)에 지운 내용이 남지 않는지 — 실제 편집기·실제 저장 경로로.
// rhwp 엔진은 연 파일의 미리보기를 그대로 다시 써 넣는다. 1.0.0은 그 파일을 그대로 디스크에 썼다.
import { expect, test } from "@playwright/test";
import JSZip from "jszip";
import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

const API = "http://127.0.0.1:8000";
const SECRET = "지울비밀문장ZQ7";
const PUBLIC = "공개문장KX2";

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crcOf = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) {
      c ^= b;
      for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crcOf(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** 알아볼 수 있는 옛 미리보기 그림: 빨간 3×2 */
function markerPng(): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(3, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.concat([0, 1].map(() => Buffer.from([0, 255, 0, 0, 255, 0, 0, 255, 0, 0])));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

function pngSize(png: Uint8Array): { width: number; height: number } {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.removeItem("coredotdocs.workspace"));
});

test("지운 글은 저장한 HWPX·HWP의 미리보기에 남지 않고, 미리보기 그림은 지금 첫 쪽으로 바뀐다", async ({ page, request }) => {
  // 미리보기 글에 비밀 문장이, 미리보기 그림에 옛 그림이 든 문서를 만든다 (한글이 저장한 파일의 모양)
  const made = await request.post(`${API}/api/documents/new`, { data: { title: `미리보기 ${Date.now()}`, markdown: `${SECRET}\n\n남는 문단`, format: "hwpx" } });
  expect(made.ok()).toBeTruthy();
  const seed = await JSZip.loadAsync(await (await request.get(`${API}/api/documents/${(await made.json()).id}/download`)).body());
  expect(await seed.file("Preview/PrvText.txt")!.async("string")).toContain(SECRET);
  const marker = markerPng();
  const original = new JSZip();
  for (const name of Object.keys(seed.files)) if (!seed.files[name].dir) original.file(name, await seed.files[name].async("uint8array"), { compression: name === "mimetype" ? "STORE" : "DEFLATE", createFolders: false });
  original.file("Preview/PrvImage.png", marker, { createFolders: false });
  const uploaded = await request.post(`${API}/api/documents`, { multipart: { file: { name: "미리보기 시험.hwpx", mimeType: "application/hwp+zip", buffer: await original.generateAsync({ type: "nodebuffer" }) } } });
  expect(uploaded.status()).toBe(201);
  const docId = (await uploaded.json()).id as string;

  await page.goto(`/?doc=${docId}`);
  await expect(page.getByTestId("studio-host")).toHaveAttribute("data-ready", "1", { timeout: 60_000 });
  // 편집기 안에서 비밀 문장을 없앤다 (라이브 세션: 편집기 플러그인이 실행한다).
  // 편집기가 다 떴어도 라이브 세션 등록은 조금 뒤다: 그 전에 부르면 서버가 대신 실행해 이 시험이 보려는 경로(편집기가 내보낸 파일)를 지나지 않는다.
  await expect.poll(async () => (await (await request.get(`${API}/api/documents/${docId}/live/status`)).json()).live, { timeout: 15_000 }).toBe(true);
  const edit = await (await request.post(`${API}/api/tools/replace_text`, { data: { arguments: { document_id: docId, find: SECRET, replace: PUBLIC } } })).json();
  expect(edit.isError).toBeFalsy();
  expect(edit.content[0].text).toContain("편집기에서 실행");
  await expect(page.locator(".docview:visible").getByTestId("doc-status")).toContainText(/리비전 2/, { timeout: 15_000 });

  // 저장 (웹판은 내려받기)
  const frame = page.frameLocator('[data-testid="studio-host"] iframe');
  await frame.locator("body").click({ position: { x: 400, y: 300 } });
  const hwpxDownload = page.waitForEvent("download");
  await page.keyboard.press(process.platform === "darwin" ? "Meta+s" : "Control+s");
  const hwpxBytes = readFileSync(await (await hwpxDownload).path());
  expect(hwpxBytes.subarray(30, 38).toString("latin1")).toBe("mimetype"); // 첫 항목
  expect(hwpxBytes.readUInt16LE(8)).toBe(0); // 압축 없음
  const saved = await JSZip.loadAsync(hwpxBytes);
  const previewText = await saved.file("Preview/PrvText.txt")!.async("string");
  expect(previewText).not.toContain(SECRET);
  expect(previewText).toContain(PUBLIC);
  for (const name of Object.keys(saved.files)) {
    if (saved.files[name].dir) continue;
    const body = Buffer.from(await saved.files[name].async("uint8array"));
    expect(body.includes(Buffer.from(SECRET, "utf8")), `${name}에 지운 글(UTF-8)`).toBe(false);
    expect(body.includes(Buffer.from(SECRET, "utf16le")), `${name}에 지운 글(UTF-16)`).toBe(false);
  }
  const picture = await saved.file("Preview/PrvImage.png")!.async("uint8array");
  expect(Buffer.from(picture).equals(marker)).toBe(false); // 옛 그림이 아니다
  expect([...picture.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  const size = pngSize(picture);
  expect(size.width).toBeGreaterThan(100); // 빈 1×1이 아니라 편집기가 그린 첫 쪽
  expect(size.height).toBeGreaterThan(100);
  expect(size.width).toBeLessThanOrEqual(724);
  expect(size.height).toBeLessThanOrEqual(1024);
  // 저장한 파일은 다시 열린다
  const reopened = await request.post(`${API}/api/documents`, { multipart: { file: { name: "다시.hwpx", mimeType: "application/hwp+zip", buffer: hwpxBytes } } });
  expect(reopened.status()).toBe(201);
  const text = (await (await request.get(`${API}/api/documents/${(await reopened.json()).id}/read`)).json()).text as string;
  expect(text).toContain(PUBLIC);
  expect(text).not.toContain(SECRET);

  // HWP로 내보내기: 미리보기 글(PrvText, UTF-16)에도 지운 글이 없다
  const view = page.locator(".docview:visible");
  await view.getByRole("menuitem", { name: "파일" }).click();
  const hwpDownload = page.waitForEvent("download");
  await view.getByRole("menuitem", { name: /HWP 형식으로 내보내기/ }).click();
  const hwpBytes = readFileSync(await (await hwpDownload).path());
  expect([...hwpBytes.subarray(0, 4)]).toEqual([0xd0, 0xcf, 0x11, 0xe0]);
  expect(hwpBytes.includes(Buffer.from(SECRET, "utf16le"))).toBe(false);
  expect(hwpBytes.includes(Buffer.from(PUBLIC, "utf16le"))).toBe(true);
  expect(hwpBytes.includes(marker)).toBe(false);
});
