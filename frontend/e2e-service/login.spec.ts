import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";

const API = "http://127.0.0.1:8001";
const tokens = () => JSON.parse(fs.readFileSync(process.env.SERVICE_TOKENS!, "utf8")) as Record<"user_alice" | "user_bob", string>;
const as = (user: "user_alice" | "user_bob") => ({ Authorization: `Bearer ${tokens()[user]}` });

/** Clerk의 브라우저 스크립트 자리에 놓는 가짜: 누가 로그인했는지와 토큰만 준다. 토큰은 실제 백엔드가 검증한다. */
async function signedIn(page: Page, user: "user_alice" | "user_bob" | null) {
  await page.addInitScript(
    ([id, token]) => {
      const session = id ? { id: "sess_1", status: "active", getToken: async () => token, user: { id }, lastActiveToken: { jwt: { claims: { sub: id, sid: "sess_1" } } } } : null;
      const resources = { client: { sessions: session ? [session] : [] }, session, user: session?.user ?? null, organization: null };
      const noop = () => {};
      const mount = (el: HTMLElement) => void (el.textContent = el.dataset.fake = "clerk");
      (window as unknown as { Clerk: unknown }).Clerk = {
        ...resources, __internal_lastEmittedResources: resources, loaded: true, version: "6", isSignedIn: !!session, load: async () => {}, addListener: (cb: (r: unknown) => void) => (cb(resources), noop), on: (_event: string, cb: (s: string) => void) => cb("ready"), off: noop,
        mountSignIn: mount, unmountSignIn: noop, mountUserButton: mount, unmountUserButton: noop, __unstable__updateProps: noop, __internal_updateProps: noop,
      };
    },
    [user, user ? tokens()[user] : ""] as const,
  );
}

test("로그인하지 않으면 편집기 대신 로그인 화면이 나오고 문서 요청을 보내지 않는다", async ({ page }) => {
  const calls: string[] = [];
  page.on("request", (r) => r.url().startsWith(API) && calls.push(r.url()));
  await signedIn(page, null);
  await page.goto("/");
  await expect(page.getByText("한글·Word 문서를 열고, AI와 함께 고칩니다.")).toBeVisible();
  await expect(page.locator("[data-fake=clerk]")).toBeVisible();
  await expect(page.getByRole("button", { name: "문서 열기…" })).toHaveCount(0);
  expect(calls).toEqual([]);
});

test("로그인한 회원은 자기 문서를 열어 고치고, 모든 요청에 토큰이 붙으며, 다른 회원에게는 보이지 않는다", async ({ page, request, browser }) => {
  const title = `앨리스 문서 ${Date.now()}`;
  const made = await request.post(`${API}/api/documents/new`, { headers: as("user_alice"), data: { title, markdown: "첫 문단", format: "hwpx" } });
  expect(made.ok()).toBeTruthy();
  const { id } = (await made.json()) as { id: string };
  const bare: string[] = [];
  const failed: string[] = [];
  page.on("request", (r) => r.url().startsWith(API) && r.method() !== "OPTIONS" && !r.headers()["authorization"] && bare.push(`${r.method()} ${r.url()}`));
  page.on("response", (r) => r.url().startsWith(API) && r.status() >= 400 && failed.push(`${r.status()} ${r.url()}`));
  await signedIn(page, "user_alice");
  await page.goto("/");
  await expect(page.locator(".tab-account")).toBeVisible();
  await page.getByRole("list", { name: "앱 문서 목록" }).getByRole("button", { name: title, exact: true }).click();
  await expect(page.getByTestId("studio-host")).toHaveAttribute("data-ready", "1", { timeout: 60_000 });

  // AI 도구의 편집이 이벤트 스트림으로 화면에 온다: 로그인 헤더를 단 스트림과 라이브 세션이 이어져 있다
  await expect.poll(async () => (await (await request.get(`${API}/api/documents/${id}/live/status`, { headers: as("user_alice") })).json()).live, { timeout: 15_000 }).toBe(true);
  const edited = await (await request.post(`${API}/api/tools/replace_text`, { headers: as("user_alice"), data: { arguments: { document_id: id, find: "첫 문단", replace: "고친 문단" } } })).json();
  expect(edited.content[0].text).toContain("편집기에서 실행");
  await expect(page.locator(".docview:visible").getByTestId("doc-status")).toContainText("리비전 2", { timeout: 15_000 });

  expect(bare).toEqual([]);
  expect(failed).toEqual([]);
  const keys = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("coredotdocs.workspace")));
  expect(keys).toEqual(["coredotdocs.workspace@user_alice"]);

  const bob = await (await browser.newContext({ baseURL: "http://localhost:3001", locale: "ko-KR" })).newPage();
  await signedIn(bob, "user_bob");
  await bob.goto(`/?doc=${id}`);
  await expect(bob.getByRole("heading", { name: "Core.Docs" })).toBeVisible();
  await expect(bob.getByText(title)).toHaveCount(0);
  await bob.close();
});

test("워크스페이스에 AI를 연결하면 그 크레딧으로 채팅하고, API 키를 묻지 않는다", async ({ page, request }) => {
  const title = `AI 문서 ${Date.now()}`;
  await request.post(`${API}/api/documents/new`, { headers: as("user_alice"), data: { title, markdown: "첫 문단", format: "hwpx" } });
  await signedIn(page, "user_alice");
  await page.goto("/");
  await page.getByRole("list", { name: "앱 문서 목록" }).getByRole("button", { name: title, exact: true }).click();
  await expect(page.getByTestId("studio-host")).toHaveAttribute("data-ready", "1", { timeout: 60_000 });
  const panel = page.getByRole("region", { name: "AI 채팅" });
  if (!(await panel.isVisible())) await page.getByRole("button", { name: /AI/ }).first().click();
  await panel.getByRole("button", { name: "AI 연결하기" }).click();
  await expect(panel.getByText("‘디자인팀’ 워크스페이스의 크레딧에서 차감됩니다")).toBeVisible();
  await expect(panel.getByLabel("core.today API 키")).toHaveCount(0);
  await panel.getByLabel("AI에게 보낼 글").fill("안녕");
  await panel.getByRole("button", { name: "보내기" }).click();
  await expect(panel.getByText(/^답입니다/)).toBeVisible();
  await page.screenshot({ path: "test-results-workspace-ai.png" });
});
