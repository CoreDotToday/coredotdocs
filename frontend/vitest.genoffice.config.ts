// third_party/genoffice-docx/packages/docx-engine의 자체 테스트(Word 실측 truths fixture 포함)를 그 자리에서 돌린다 (설계 문서 04 §12 D4).
// 그 폴더에는 node_modules가 없으므로 bare import(jszip·fast-xml-parser·utif2)와 `@genoffice/*`를 여기서 푼다.
import path from "node:path";
import { defineConfig } from "vitest/config";
import { genofficeAliases } from "./vitest.config";

const THIRD = path.resolve(__dirname, "..", "third_party", "genoffice-docx");
const ENGINE = path.join(THIRD, "packages", "docx-engine");
const nm = (name: string) => path.resolve(__dirname, "node_modules", name);

export default defineConfig({
  root: ENGINE,
  resolve: {
    alias: [
      ...genofficeAliases(THIRD),
      // 엔진 시험은 '../src/index'를 그대로 읽는다: 우리 입구 심(shims/docx-engine.ts)의 다리(engine-bridge)를 거치지 않은 순수한 엔진을 검사한다
      { find: /^jszip$/, replacement: nm("jszip") }, { find: /^fast-xml-parser$/, replacement: nm("fast-xml-parser") }, { find: /^utif2$/, replacement: nm("utif2") },
      // 상위 시험의 엄격한 XML 검사(tests/helpers/strict-xml.ts)가 쓴다 — 우리 번들에는 들어가지 않는 개발 의존성
      { find: /^saxes$/, replacement: nm("saxes") }],
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    setupFiles: [path.join(ENGINE, "tests/setup-equality.ts")],
    testTimeout: 20000,
  },
});
