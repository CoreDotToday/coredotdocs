import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { partText } from "./docx-fixture";

const API = "http://127.0.0.1:8000";
// 2×2 PNG (서버가 60mm 너비로 넣는다)
const DOT = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==", "base64");

async function documentWithPicture(request: APIRequestContext) {
  const created = await request.post(`${API}/api/documents/new`, { data: { title: `Word 그림 ${Date.now()}`, markdown: "# 그림 시험\n\n첫 문단 글이 여기에 있다. 글이 그림 둘레로 어떻게 놓이는지 보려고 조금 길게 적는다.\n\n둘째 문단 글.", format: "docx" } });
  expect(created.ok()).toBeTruthy();
  const doc = (await created.json()) as { id: string };
  const image = await request.post(`${API}/api/documents/${doc.id}/images`, { multipart: { file: { name: "dot.png", mimeType: "image/png", buffer: DOT } } });
  const inserted = await request.post(`${API}/api/tools/insert_image`, { data: { arguments: { document_id: doc.id, image_id: (await image.json()).image_id, after: 2, width_mm: 60 } } });
  expect((await inserted.json()).isError).toBeFalsy();
  return doc;
}

/** 서버가 가진 사본에서 그림 drawing을 읽는다 */
async function serverDrawing(request: APIRequestContext, id: string) {
  const bytes = Buffer.from(await (await request.get(`${API}/api/documents/${id}/download`)).body());
  const xml = await partText(bytes, "word/document.xml");
  const d = xml.slice(xml.indexOf("<w:drawing"), xml.indexOf("</w:drawing>"));
  const extent = /<wp:extent\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/.exec(d);
  const offset = (axis: "H" | "V") => Number(new RegExp(`<wp:position${axis}[^>]*>\\s*<wp:posOffset>(-?\\d+)`).exec(d)?.[1] ?? NaN);
  return { kind: /<wp:(inline|anchor)/.exec(d)?.[1], cx: Number(extent?.[1]), cy: Number(extent?.[2]), wrap: /<wp:(wrap\w+)/.exec(d)?.[1], behind: /behindDoc="(\d)"/.exec(d)?.[1], x: offset("H"), y: offset("V") };
}

/** 문단 안 그림, 또는 다시 열어 그림 블록이 된 떠 있는 그림 */
const picture = (page: Page) => page.locator(".tiptap img.doc-inline-img, .tiptap img.doc-protected-img");
const wrapBox = (page: Page) => page.getByLabel("그림 배치");

/** 그림 한가운데를 누른다 (떠 있는 그림은 문단 상자에 덮여 있을 수 있어 요소가 아니라 자리를 누른다) */
async function pick(page: Page) {
  const box = (await picture(page).boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(wrapBox(page)).toBeVisible();
}

async function open(page: Page, id: string) {
  await page.setViewportSize({ width: 1400, height: 950 });
  await page.goto(`/documents/${id}`);
  await expect(page.locator(`[data-cdd-doc="${id}"][data-ready="1"]`)).toBeVisible({ timeout: 60_000 });
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.removeItem("coredotdocs.workspace"));
});

test("Word 그림: 모서리를 끌거나 너비를 적어 크기를 바꾸면 파일에 적힌다", async ({ page, request }) => {
  const doc = await documentWithPicture(request);
  await open(page, doc.id);
  expect(await serverDrawing(request, doc.id)).toMatchObject({ kind: "inline", cx: 2160000, cy: 2160000 });
  await pick(page);
  await expect(wrapBox(page)).toHaveValue("inline");
  const handle = (await page.locator(".img-resize-handle-se").boundingBox())!;
  await page.mouse.move(handle.x + 4, handle.y + 4);
  await page.mouse.down();
  await page.mouse.move(handle.x + 64, handle.y + 64, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await serverDrawing(request, doc.id)).cx, { timeout: 15_000 }).toBeGreaterThan(2500000);
  // 너비 40mm: 높이는 비율대로 (1mm = 36000 EMU). Esc는 적던 값을 버린다
  await pick(page);
  const resized = (await serverDrawing(request, doc.id)).cx;
  await page.getByLabel("그림 너비(mm)").fill("10");
  await page.getByLabel("그림 너비(mm)").press("Escape");
  await expect(page.getByLabel("그림 너비(mm)")).not.toHaveValue("10");
  await page.waitForTimeout(1500);
  expect((await serverDrawing(request, doc.id)).cx).toBe(resized);
  await pick(page);
  await page.getByLabel("그림 너비(mm)").fill("40");
  await page.getByLabel("그림 너비(mm)").press("Enter");
  await expect.poll(async () => Math.round((await serverDrawing(request, doc.id)).cx / 36000), { timeout: 15_000 }).toBe(40);
  const sized = await serverDrawing(request, doc.id);
  expect(Math.round(sized.cy / 36000)).toBe(40);
  expect(sized.kind).toBe("inline");
});

test("Word 그림: 배치를 바꾸고(어울림·글 뒤로·자리 차지·글 앞으로·글자처럼) 떠 있는 그림을 끌어 옮긴다", async ({ page, request }) => {
  const doc = await documentWithPicture(request);
  await open(page, doc.id);
  await pick(page);

  // 어울림: 그림 왼쪽, 글이 오른쪽으로 흐른다
  await wrapBox(page).selectOption("square-left");
  await expect.poll(async () => (await serverDrawing(request, doc.id)).wrap, { timeout: 15_000 }).toBe("wrapSquare");
  expect(await serverDrawing(request, doc.id)).toMatchObject({ kind: "anchor", behind: "0", cx: 2160000 });
  await expect(wrapBox(page)).toHaveValue("square-left"); // 그림이 고른 채로 남는다
  const text = page.locator(".tiptap p", { hasText: "첫 문단 글이" });
  expect((await text.boundingBox())!.y).toBeLessThan((await picture(page).boundingBox())!.y + 100); // 글이 그림 옆으로 올라왔다

  // 떠 있는 그림을 다시 눌러 고를 수 있다 (뒤 문단 상자가 덮지 않는다)
  await text.click();
  await expect(wrapBox(page)).toHaveCount(0);
  await pick(page);

  // 글 뒤로: 글이 그림 위에 겹친다. 그림의 글자 아닌 곳을 눌러 다시 고른다
  await wrapBox(page).selectOption("behind");
  await expect.poll(async () => (await serverDrawing(request, doc.id)).behind, { timeout: 15_000 }).toBe("1");
  expect((await serverDrawing(request, doc.id)).wrap).toBe("wrapNone");
  await page.locator(".tiptap h1, .tiptap p").first().click();
  await expect(wrapBox(page)).toHaveCount(0);
  const behind = (await picture(page).boundingBox())!;
  await page.mouse.click(behind.x + behind.width - 12, behind.y + behind.height - 12);
  await expect(wrapBox(page)).toHaveValue("behind");

  // 자리 차지(위·아래)
  await wrapBox(page).selectOption("topBottom");
  await expect.poll(async () => (await serverDrawing(request, doc.id)).wrap, { timeout: 15_000 }).toBe("wrapTopAndBottom");

  // 글 앞으로 → 끌어 옮기면 자리가 단·문단에서 잰 값으로 적힌다
  await pick(page);
  await wrapBox(page).selectOption("front");
  await expect.poll(async () => (await serverDrawing(request, doc.id)).wrap, { timeout: 15_000 }).toBe("wrapNone");
  expect((await serverDrawing(request, doc.id)).behind).toBe("0");
  const front = (await picture(page).boundingBox())!;
  await page.mouse.move(front.x + front.width / 2, front.y + front.height / 2);
  await page.mouse.down();
  await page.mouse.move(front.x + front.width / 2 + 150, front.y + front.height / 2 + 90, { steps: 12 });
  await page.mouse.up();
  await expect.poll(async () => (await serverDrawing(request, doc.id)).x, { timeout: 15_000 }).toBeGreaterThan(1300000); // 150px ≈ 1,428,750 EMU
  const moved = await serverDrawing(request, doc.id);
  expect(moved.y).toBeGreaterThan(800000);
  const after = (await picture(page).boundingBox())!;
  expect(Math.abs(after.x - front.x - 150)).toBeLessThan(3);
  expect(Math.abs(after.y - front.y - 90)).toBeLessThan(3);

  // 다시 열어도 같은 자리
  await page.reload();
  await expect(page.locator(`[data-cdd-doc="${doc.id}"][data-ready="1"]`)).toBeVisible({ timeout: 60_000 });
  const reopened = (await picture(page).boundingBox())!;
  expect(Math.abs(reopened.x - after.x)).toBeLessThan(3);
  expect(Math.abs(reopened.y - after.y)).toBeLessThan(3);

  // 다시 연 떠 있는 그림(그림 블록)도 같은 막대로 고친다: 어울림(그림 오른쪽) → 너비 30mm → 글자처럼
  await pick(page);
  await expect(wrapBox(page)).toHaveValue("front");
  await wrapBox(page).selectOption("square-right");
  await expect.poll(async () => (await serverDrawing(request, doc.id)).wrap, { timeout: 15_000 }).toBe("wrapSquare");
  await expect(wrapBox(page)).toHaveValue("square-right");
  await page.getByLabel("그림 너비(mm)").fill("30");
  await page.getByLabel("그림 너비(mm)").press("Enter");
  await expect.poll(async () => Math.round((await serverDrawing(request, doc.id)).cx / 36000), { timeout: 15_000 }).toBe(30);
  await wrapBox(page).selectOption("inline"); // 그림은 고른 채로 남아 있다
  await expect.poll(async () => (await serverDrawing(request, doc.id)).kind, { timeout: 15_000 }).toBe("inline");
  expect(Math.round((await serverDrawing(request, doc.id)).cy / 36000)).toBe(30);
});
