// 엔진 차등 검사용 (scripts/engine-diff.mjs). third_party/genoffice-docx를 그 자리에서 읽어 scripts/engine-diff.dump.ts 하나만 돌린다.
import path from "node:path";
import { defineConfig } from "vitest/config";
import { genofficeAliases } from "./vitest.config";

const THIRD = path.resolve(__dirname, "..", "third_party", "genoffice-docx");
const nm = (name: string) => path.resolve(__dirname, "node_modules", name);

export default defineConfig({
  root: __dirname,
  resolve: {
    alias: [
      ...genofficeAliases(THIRD),
      { find: /^jszip$/, replacement: nm("jszip") },
      { find: /^fast-xml-parser$/, replacement: nm("fast-xml-parser") },
      { find: /^utif2$/, replacement: nm("utif2") },
      { find: /^react$/, replacement: nm("react") },
      { find: /^react\/jsx-runtime$/, replacement: nm("react/jsx-runtime.js") },
      { find: /^react\/jsx-dev-runtime$/, replacement: nm("react/jsx-dev-runtime.js") },
      { find: /^@tiptap\/(.*)$/, replacement: nm("@tiptap/$1") },
    ],
  },
  test: {
    environment: "jsdom",
    include: ["scripts/engine-diff.dump.ts"],
    testTimeout: 600_000,
  },
});
