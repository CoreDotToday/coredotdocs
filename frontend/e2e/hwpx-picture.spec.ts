import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { deflateSync } from "node:zlib";
import { partText } from "./docx-fixture";

const API = "http://127.0.0.1:8000";

/** 색이 번지는 PNG (가로 240 × 세로 150). 화면에서 그림 자리를 눈으로도 알아볼 수 있다. */
function gradientPng(width = 240, height = 150): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const rows = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const at = y * (1 + width * 3);
    for (let x = 0; x < width; x++) rows.set([Math.floor((x * 255) / width), Math.floor((y * 255) / height), 160], at + 1 + x * 3);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

/** 제목 · 그림(가운데, 글자처럼 취급) · 문단 둘인 한글 문서. 그림은 AI 도구(insert_image)로 넣는다. */
async function documentWithPicture(request: APIRequestContext) {
  const created = await request.post(`${API}/api/documents/new`, { data: { title: `그림 편집 ${Date.now()}`, markdown: "# 그림 시험\n\n첫 문단 글이 여기에 있다.\n\n둘째 문단 글.", format: "hwpx" } });
  expect(created.ok()).toBeTruthy();
  const doc = (await created.json()) as { id: string };
  const image = await request.post(`${API}/api/documents/${doc.id}/images`, { multipart: { file: { name: "gradient.png", mimeType: "image/png", buffer: gradientPng() } } });
  const inserted = await request.post(`${API}/api/tools/insert_image`, { data: { arguments: { document_id: doc.id, image_id: (await image.json()).image_id, after: 2, width_mm: 60 } } });
  expect((await inserted.json()).isError).toBeFalsy();
  return doc;
}

/** 서버가 가진 사본에서 그림의 크기·배치·자리를 읽는다 */
async function serverPicture(request: APIRequestContext, id: string) {
  const bytes = Buffer.from(await (await request.get(`${API}/api/documents/${id}/download`)).body());
  const xml = await partText(bytes, "Contents/section0.xml");
  const pic = xml.slice(xml.indexOf("<hp:pic"), xml.indexOf("</hp:pic>"));
  const of = (tag: string, name: string) => new RegExp(`<hp:${tag}\\b[^>]*\\b${name}="([^"]*)"`).exec(pic)?.[1] ?? "";
  return { width: Number(of("sz", "width")), height: Number(of("sz", "height")), wrap: of("pic", "textWrap"), treatAsChar: of("pos", "treatAsChar"), vertOffset: Number(of("pos", "vertOffset")), horzOffset: Number(of("pos", "horzOffset")) };
}

function status(page: Page) {
  return page.locator(".docview:visible").getByTestId("doc-status");
}

async function open(page: Page, id: string) {
  await page.setViewportSize({ width: 1400, height: 950 });
  await page.goto(`/?doc=${id}`);
  await expect(page.getByTestId("studio-host")).toHaveAttribute("data-ready", "1", { timeout: 60_000 });
  await expect(status(page)).toContainText("리비전 2");
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.removeItem("coredotdocs.workspace"));
});

test("AI 도구로 넣은 그림은 패키지 뿌리의 BinData에 들어가 편집기에 보인다", async ({ page, request }) => {
  const doc = await documentWithPicture(request);
  const bytes = Buffer.from(await (await request.get(`${API}/api/documents/${doc.id}/download`)).body());
  expect((await partText(bytes, "Contents/content.hpf"))).toContain('href="BinData/image1.png"');
  await expect(partText(bytes, "BinData/image1.png")).resolves.toBeTruthy(); // 목록이 가리키는 자리에 있다 (1.1.0까지는 Contents/BinData/)
  await open(page, doc.id);
  // 그림 한가운데 화소가 종이 색(흰색)이 아니다
  const shot = await page.screenshot({ clip: { x: 500, y: 500, width: 20, height: 20 } });
  const white = await page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.width;
    c.height = img.height;
    const ctx = c.getContext("2d")!;
    ctx.drawImage(img, 0, 0);
    const [r, g, b] = ctx.getImageData(c.width >> 1, c.height >> 1, 1, 1).data;
    return r > 245 && g > 245 && b > 245;
  }, shot.toString("base64"));
  expect(white).toBe(false);
});

test("그림 크기·배치·자리를 바꾸면 리비전으로 올라가고 다시 열어도 그대로다", async ({ page, request }) => {
  const doc = await documentWithPicture(request);
  await open(page, doc.id);
  const before = await serverPicture(request, doc.id);
  expect(before).toMatchObject({ wrap: "TOP_AND_BOTTOM", treatAsChar: "1" });

  // 크기: 그림을 고르고 오른쪽 아래 모서리를 끈다 (스튜디오는 이 편집을 'document-changed'로만 알린다 — changeSeq는 그대로)
  await page.mouse.click(510, 507);
  await page.mouse.move(646, 592);
  await page.mouse.down();
  await page.mouse.move(700, 626, { steps: 8 });
  await page.mouse.up();
  await expect(page.getByRole("tab").first()).toContainText("●");
  await expect(status(page)).toContainText("리비전 3", { timeout: 15_000 });
  const resized = await serverPicture(request, doc.id);
  expect(resized.width).toBeGreaterThan(before.width + 1000);
  expect(resized.height).toBeGreaterThan(before.height + 500);
  // 커진 그림이 아래 문단을 밀어낸다: 처음에 첫 문단 글이 있던 줄(그림 바로 아래)이 이제 그림이다
  const covered = await page.screenshot({ clip: { x: 400, y: 600, width: 200, height: 20 } });
  const below = await page.screenshot({ clip: { x: 160, y: 632, width: 220, height: 28 } });
  const ink = (png: Buffer) =>
    page.evaluate(async (b64) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext("2d")!;
      ctx.drawImage(img, 0, 0);
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      let dark = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] < 90 && d[i + 1] < 90 && d[i + 2] < 90) dark++;
      return dark;
    }, png.toString("base64"));
  expect(await ink(covered)).toBeLessThan(20); // 그림 위에 글이 겹쳐 그려지지 않는다
  expect(await ink(below)).toBeGreaterThan(100); // 글은 그림 아래로 내려갔다

  // 배치: 개체 속성 → 글자처럼 취급 끄기 → 글 뒤로 → 설정
  const frame = page.frameLocator('[data-testid="studio-host"] iframe');
  await page.mouse.click(520, 520, { button: "right" });
  await frame.getByText("개체 속성(P)...").click();
  await frame.getByText("글자처럼 취급(C)").click();
  await frame.locator('.pp-dialog button[title="글 뒤로"]').click();
  await frame.getByText("설정(D)").click();
  await expect(status(page)).toContainText("리비전 4", { timeout: 15_000 });
  expect(await serverPicture(request, doc.id)).toMatchObject({ wrap: "BEHIND_TEXT", treatAsChar: "0" });

  // 자리: 그림을 끌어 옮긴다 (이제 문단 왼쪽 위에 놓여 있다)
  await page.mouse.move(300, 520);
  await page.mouse.down();
  await page.mouse.move(450, 620, { steps: 10 });
  await page.mouse.up();
  await expect.poll(async () => (await serverPicture(request, doc.id)).horzOffset, { timeout: 15_000 }).toBeGreaterThan(3000);
  const moved = await serverPicture(request, doc.id);
  expect(moved.vertOffset).toBeGreaterThan(2000);

  // 다시 열어도 그대로
  await page.reload();
  await expect(page.getByTestId("studio-host")).toHaveAttribute("data-ready", "1", { timeout: 60_000 });
  expect(await serverPicture(request, doc.id)).toEqual(moved);
});
