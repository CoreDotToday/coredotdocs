import { defineConfig } from "@playwright/test";
import path from "node:path";

// 고객용 서비스 모드(로그인)의 화면 시험. 기본 시험(playwright.config.ts)과 함께 띄우지 않는다 — next dev는 한 폴더에 하나만 뜬다.
process.env.SERVICE_TOKENS ??= path.join(__dirname, "test-results-service-tokens.json");
export default defineConfig({
  testDir: "./e2e-service",
  timeout: 60_000,
  workers: 1,
  use: { baseURL: "http://localhost:3001", locale: "ko-KR" },
  webServer: [
    { command: "cd ../backend && uv run python -m tests.service_server", url: "http://127.0.0.1:8001/api/health", reuseExistingServer: false, timeout: 60_000, env: { EDITOR_CORS_ORIGINS: '["http://localhost:3001"]' } },
    { command: "pnpm dev --port 3001", url: "http://localhost:3001", reuseExistingServer: false, timeout: 180_000, env: { API_PUBLIC_URL: "http://127.0.0.1:8001", EDITOR_CLERK_PUBLISHABLE_KEY: `pk_test_${Buffer.from("clerk.test.invalid$").toString("base64")}` } },
  ],
});
