import { defineConfig } from "@playwright/test";

// 백엔드(8000)와 프런트엔드(3000)를 함께 띄운다. PostgreSQL(5441)은 미리 떠 있어야 한다.
export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  retries: 0,
  // 시험들이 백엔드 하나와 "보이는 탭 하나"의 라이브 세션을 함께 쓴다 — 나란히 돌리면 서로의 문서·세션을 건드려 가끔 실패한다
  workers: 1,
  use: { baseURL: "http://localhost:3000", locale: "ko-KR" },
  webServer: [
    { command: "cd ../backend && uv run uvicorn app.main:app --port 8000", url: "http://127.0.0.1:8000/api/health", reuseExistingServer: true, timeout: 120_000 },
    { command: "pnpm dev --port 3000", url: "http://localhost:3000", reuseExistingServer: true, timeout: 180_000 },
  ],
});
