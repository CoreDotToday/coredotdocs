#!/usr/bin/env node
// 상위 GenOffice 체크아웃에서 third_party/genoffice-docx/를 다시 가져온다 (설계 문서 04 §12, ORIGIN.md).
//
//   node scripts/import-genoffice.mjs --from <genoffice 체크아웃> [--scope engine|all] [--dry [--list]]
//
// 범위 (--scope, 기본 engine)
//   engine  헤드리스 엔진만: packages/docx-engine·packages/zip-gate를 통째로 복사하고(src·tests·scripts·설정),
//           그 소스가 `@genoffice/<패키지>`로 가져오는 다른 패키지 파일의 닫힘을 함께 가져온다. 편집기 렌더러는 그대로 둔다.
//   all     위에 더해 편집기 렌더러(apps/docs/src/renderer)를 입구 파일에서 닿는 닫힘으로 다시 가져온다.
//           2026-12 기준 상위 렌더러는 리본·대화상자 컴포넌트까지 닫힘에 끌려와(132 → 342개) 우리 셸에 그대로 맞지 않는다.
//           --dry로 범위를 먼저 확인할 것.
//
// 공통
//   - 우리가 쓴 파일(shims/, cdd-canvas-pagination.ts, editor/image-source.ts, ORIGIN.md)은 건드리지 않는다.
//   - 끝에 로컬 패치(scripts/genoffice-patches.mjs)를 "정확히 N번" 규칙으로 다시 건다. 한 곳이라도 어긋나면 실패한다.
//   - --dry는 아무것도 쓰지 않고 닫힘·풀지 못한 가져오기·사라지는 파일만 알린다.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyPatches } from "./genoffice-patches.mjs";

const ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..");
const DEST = path.join(ROOT, "third_party", "genoffice-docx");
const args = process.argv.slice(2);
const DRY = args.includes("--dry");
const scopeIdx = args.indexOf("--scope");
const SCOPE = scopeIdx >= 0 ? args[scopeIdx + 1] : "engine";
if (SCOPE !== "engine" && SCOPE !== "all") {
  console.error(`--scope는 engine 또는 all 입니다: ${SCOPE}`);
  process.exit(2);
}
const ALL = SCOPE === "all";
const fromIdx = args.indexOf("--from");
const SRC = fromIdx >= 0 ? path.resolve(args[fromIdx + 1] ?? "") : "";
if (!SRC || !existsSync(path.join(SRC, "packages", "docx-engine", "package.json"))) {
  console.error("사용법: node scripts/import-genoffice.mjs --from <genoffice 체크아웃> [--scope engine|all] [--dry [--list]]");
  process.exit(2);
}

const RENDERER = "apps/docs/src/renderer";
/** 통째로 가져오는 패키지 폴더 (node_modules·빌드 산출물 제외). */
const WHOLE = ["packages/docx-engine", "packages/zip-gate"];
/** 렌더러 닫힘의 입구. cdd-canvas-pagination.ts(우리 각색)가 가져오는 파일도 여기서 닿아야 한다. */
const ENTRIES = [
  "editor/extensions.ts", "editor/convert.ts", "editor/pagination-gaps.ts", "editor/local-edit.ts", "editor/hf-editor.ts",
  "page-margins.ts", "doc-state.ts", "hf-sections.ts", "doc-style-css.ts", "hf-phantom.ts", "ai/redact.ts",
  "pagination.ts", "pagination-hf.ts", "pagination-index.ts", "pagination-lines.ts", "pagination-measure.ts",
  "pagination-sections.ts", "pagination-slices.ts", "pagination-types.ts", "line-metrics.ts", "note-format.ts", "i18n/locale.ts",
].map((f) => `${RENDERER}/${f}`);
/** 닫힘과 무관하게 그대로 가져오는 것. */
const EXTRA_FILES = [`${RENDERER}/styles.css`, `${RENDERER}/fonts/stand-in-boxes.json`, "apps/docs/tests/truths.test.ts", "tsconfig.base.json", "packages/ui/src/tokens.css"];
const EXTRA_DIRS = [`${RENDERER}/i18n`];
/** 우리가 쓴 파일: 상위에 같은 이름이 생기더라도 덮어쓰지 않고, 지우지도 않는다. */
const OURS = new Set([`${RENDERER}/cdd-canvas-pagination.ts`, `${RENDERER}/editor/image-source.ts`, `${RENDERER}/ORIGIN.md`, `${RENDERER}/FILES.txt`]);
/**
 * 1.0.0 공개 전 라이선스·개인정보 점검에서 바꾼 시험 자료 (ORIGIN.md "coredotdocs의 변경").
 * KEEP: 우리가 만든 대체 자료 — 상위에 없어도 지우지 않고, 같은 이름이 있어도 덮어쓰지 않는다.
 * SKIP: 출처가 불명확해 배포 소스에서 뺀 상위 파일 — 다시 들여오지 않는다.
 */
const KEEP = new Set([
  "packages/docx-engine/tests/fixtures/alpha-square.emf", "packages/docx-engine/tests/fixtures/centered-caption.emf",
  "packages/docx-engine/tests/fixtures/mapping-grid.emf", "packages/docx-engine/tests/fixtures/mask-xor.wmf",
  "packages/docx-engine/tests/fixtures/truths/render-hf-inline-picture/probe.docx",
]);
const SKIP = new Set([
  "packages/docx-engine/tests/fixtures/ole-caption.emf", "packages/docx-engine/tests/fixtures/ole-icon.wmf",
  "packages/docx-engine/tests/fixtures/w-icon.emf", "packages/docx-engine/tests/fixtures/wrench.emf",
]);
/**
 * engine 범위에서 손대지 않는 폴더. Word 실측 truths 자료는 엔진 폴더 안에 있지만 기대값이 렌더러의 계산식(apps/docs/tests/truths.test.ts)에
 * 묶여 있다: 렌더러를 그대로 두는 동안은 그 렌더러가 만족하던 자료를 그대로 두어야 회귀 검사가 된다.
 */
const HELD_IN_ENGINE_SCOPE = ["packages/docx-engine/tests/fixtures/truths/"];
/** `@genoffice/ui`는 심이 대신한다: 심이 다시 내보내는 상위 모듈만 닫힘에 넣는다. */
const UI_SHIM = path.join(DEST, "shims", "ui.ts");

const read = (rel) => readFileSync(path.join(SRC, rel), "utf8");
const has = (rel) => existsSync(path.join(SRC, rel)) && statSync(path.join(SRC, rel)).isFile();
const posix = (p) => p.split(path.sep).join("/");

const exportsOf = new Map();
function packageExports(pkg) {
  if (!exportsOf.has(pkg)) {
    const file = path.join(SRC, "packages", pkg, "package.json");
    exportsOf.set(pkg, existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).exports ?? null : undefined);
  }
  return exportsOf.get(pkg);
}

/** 가져오기 지정자 하나를 상위 저장소 안의 파일 경로로 푼다. 바깥(npm) 모듈은 null, 풀지 못하면 undefined. */
function resolveSpec(spec, fromRel) {
  const clean = spec.replace(/[?#].*$/, "");
  if (clean.startsWith(".")) {
    const base = posix(path.normalize(path.join(path.dirname(fromRel), clean)));
    const tries = [base, `${base}.ts`, `${base}.tsx`, `${base}.mts`, `${base}.json`, `${base}.css`, `${base}/index.ts`, `${base}/index.tsx`];
    if (/\.m?js$/.test(base)) tries.push(base.replace(/\.m?js$/, ".ts"), base.replace(/\.m?js$/, ".tsx"));
    return tries.find(has);
  }
  const m = /^@genoffice\/([^/]+)(?:\/(.*))?$/.exec(clean);
  if (!m) return null;
  const [, pkg, sub] = m;
  if (pkg === "ui" && !sub) return "@shim:ui";
  const exp = packageExports(pkg);
  if (exp === undefined) return undefined;
  const key = sub ? `./${sub}` : ".";
  let target = exp?.[key];
  if (!target && exp) {
    for (const [pattern, to] of Object.entries(exp)) {
      if (!pattern.endsWith("/*") || typeof to !== "string") continue;
      const head = pattern.slice(0, -1);
      if (key.startsWith(head)) target = to.replace("*", key.slice(head.length));
    }
  }
  if (typeof target === "object" && target) target = target.import ?? target.default ?? target.types;
  if (typeof target !== "string") return undefined;
  const rel = posix(path.normalize(path.join("packages", pkg, target)));
  return has(rel) ? rel : undefined;
}

const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\bnew\s+URL\(\s*)(['"])([^'"\n]+)\1/g;
function specsOf(text) {
  const out = new Set();
  // 주석 안의 예시 가져오기를 따라가지 않도록 줄·블록 주석을 대충 걷어낸다 (문자열 안의 // 는 URL 정도라 영향 없음)
  const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  for (const m of code.matchAll(SPEC)) out.add(m[2]);
  return [...out];
}

const closure = new Set();
const unresolved = new Map();
const uiNames = new Map();
function note(map, key, from) {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(from);
}
function visit(rel) {
  if (closure.has(rel)) return;
  closure.add(rel);
  if (!/\.(ts|tsx|mts)$/.test(rel)) return;
  const text = read(rel);
  for (const spec of specsOf(text)) {
    const to = resolveSpec(spec, rel);
    if (to === null) continue;
    if (to === undefined) { note(unresolved, spec, rel); continue; }
    if (to === "@shim:ui") {
      for (const m of text.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"]@genoffice\/ui['"]/g)) {
        for (const name of m[1].split(",").map((s) => s.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]).filter(Boolean)) note(uiNames, name, rel);
      }
      continue;
    }
    visit(to);
  }
}

// 1) 통째 패키지 안의 소스가 가져오는 다른 패키지 파일
function listTree(rel, out = []) {
  for (const name of readdirSync(path.join(SRC, rel))) {
    if (name === "node_modules" || name === "dist" || name === "coverage" || name.startsWith(".")) continue;
    const child = `${rel}/${name}`;
    if (statSync(path.join(SRC, child)).isDirectory()) listTree(child, out);
    else out.push(child);
  }
  return out;
}
const held = (rel) => !ALL && HELD_IN_ENGINE_SCOPE.some((prefix) => rel.startsWith(prefix));
const wholeFiles = WHOLE.flatMap((dir) => listTree(dir)).filter((rel) => !SKIP.has(rel) && !KEEP.has(rel) && !held(rel));
for (const rel of wholeFiles) if (/\/src\/.*\.(ts|tsx|mts)$/.test(rel)) visit(rel);
// 2) 렌더러 입구와 우리 각색 파일이 가져오는 것 (--scope all에서만)
for (const rel of ALL ? ENTRIES : []) {
  if (!has(rel)) { note(unresolved, `(입구 없음) ${rel}`, "ENTRIES"); continue; }
  visit(rel);
}
for (const ours of ALL ? OURS : []) {
  const file = path.join(DEST, ours);
  if (!/\.ts$/.test(ours) || !existsSync(file)) continue;
  for (const spec of specsOf(readFileSync(file, "utf8"))) {
    const to = resolveSpec(spec, ours);
    if (to === undefined && !existsSync(path.join(DEST, posix(path.normalize(path.join(path.dirname(ours), spec))) + ".ts"))) note(unresolved, spec, ours);
    else if (to && to !== "@shim:ui") visit(to);
  }
}
// 3) ui 심이 다시 내보내는 상위 모듈
if (ALL && existsSync(UI_SHIM)) {
  for (const spec of specsOf(readFileSync(UI_SHIM, "utf8"))) {
    const to = resolveSpec(spec, "shims/ui.ts");
    if (to) visit(to);
    else if (to === undefined) note(unresolved, spec, "shims/ui.ts");
  }
}
for (const rel of ALL ? EXTRA_FILES : ["tsconfig.base.json"]) if (has(rel)) closure.add(rel); else note(unresolved, `(없음) ${rel}`, "EXTRA_FILES");
for (const dir of ALL ? EXTRA_DIRS : []) for (const rel of listTree(dir)) closure.add(rel);

const wholeSet = new Set(wholeFiles);
const picked = [...closure].filter((rel) => !wholeSet.has(rel) && !OURS.has(rel)).sort();
const touchedPackages = new Set(picked.filter((r) => r.startsWith("packages/")).map((r) => r.split("/")[1]));
for (const pkg of touchedPackages) picked.push(`packages/${pkg}/package.json`);
const want = new Set([...wholeFiles, ...picked]);

function trackedUnder(dir) {
  const out = execFileSync("git", ["-C", ROOT, "ls-files", "--", path.join("third_party", "genoffice-docx", dir)], { encoding: "utf8", maxBuffer: 64 << 20 });
  return out.split("\n").filter(Boolean).map((p) => p.slice("third_party/genoffice-docx/".length));
}
// engine 범위에서는 통째 패키지 안에서만 지운다: 다른 패키지의 옛 파일은 그대로 둔 렌더러가 아직 쓸 수 있다
const existing = ALL ? [...trackedUnder("packages"), ...trackedUnder("apps")] : WHOLE.flatMap((dir) => trackedUnder(dir));
const stale = existing.filter((rel) => !want.has(rel) && !OURS.has(rel) && !KEEP.has(rel) && !held(rel));
const added = [...want].filter((rel) => !existsSync(path.join(DEST, rel)));

const commit = execFileSync("git", ["-C", SRC, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const commitDate = execFileSync("git", ["-C", SRC, "log", "-1", "--format=%cs"], { encoding: "utf8" }).trim();
const dirty = execFileSync("git", ["-C", SRC, "status", "--porcelain", "--", "packages", "apps/docs"], { encoding: "utf8" }).trim();

console.log(`범위 ${SCOPE} · 상위 커밋 ${commit} (${commitDate})${dirty ? " — 주의: 작업 폴더에 커밋되지 않은 변경이 있습니다" : ""}`);
console.log(`통째 ${wholeFiles.length}개 + 닫힘 ${picked.length}개 = ${want.size}개 · 새로 생김 ${added.length} · 사라짐 ${stale.length}`);
const rendererPicked = picked.filter((r) => r.startsWith(RENDERER) && !r.startsWith(`${RENDERER}/i18n/`));
console.log(`렌더러 닫힘(i18n 제외) ${rendererPicked.length}개, 다른 패키지에서 ${picked.filter((r) => r.startsWith("packages/")).length}개 (${[...touchedPackages].sort().join(", ")})`);
if (uiNames.size) console.log(`@genoffice/ui에서 쓰는 이름(심이 내보내야 함): ${[...uiNames.keys()].sort().join(", ")}`);
if (unresolved.size) {
  console.log("풀지 못한 가져오기:");
  for (const [spec, froms] of [...unresolved].sort()) console.log(`  ${spec}  ← ${[...froms].slice(0, 3).join(", ")}${froms.size > 3 ? ` 외 ${froms.size - 3}` : ""}`);
}
if (DRY) {
  if (args.includes("--list")) {
    console.log("--- 새로 생김 ---\n" + added.filter((r) => !r.includes("/tests/")).join("\n"));
    console.log("--- 사라짐 ---\n" + stale.filter((r) => !r.includes("/tests/")).join("\n"));
  }
  process.exit(0);
}
if (dirty) {
  console.error("상위 체크아웃이 깨끗하지 않습니다. 커밋된 상태에서만 가져옵니다.");
  process.exit(1);
}

for (const rel of stale) rmSync(path.join(DEST, rel), { force: true });
let written = 0;
for (const rel of want) {
  const to = path.join(DEST, rel);
  const data = readFileSync(path.join(SRC, rel));
  if (existsSync(to) && Buffer.compare(readFileSync(to), data) === 0) continue;
  mkdirSync(path.dirname(to), { recursive: true });
  writeFileSync(to, data);
  written += 1;
}
cpSync(path.join(SRC, "NOTICE"), path.join(DEST, "NOTICE-upstream"));
// 빈 폴더 정리
(function prune(dir) {
  for (const name of readdirSync(dir)) {
    const child = path.join(dir, name);
    if (statSync(child).isDirectory()) prune(child);
  }
  if (dir !== DEST && readdirSync(dir).length === 0) rmSync(dir, { recursive: true });
})(DEST);
if (ALL) writeFileSync(path.join(DEST, RENDERER, "FILES.txt"), [...want].filter((r) => r.startsWith("apps/")).sort().join("\n") + "\n");
// 범위마다 가져온 커밋이 다를 수 있다: 엔진과 렌더러를 따로 적는다
const upstreamFile = path.join(DEST, "UPSTREAM.json");
const upstream = existsSync(upstreamFile) ? JSON.parse(readFileSync(upstreamFile, "utf8")) : { repository: "https://github.com/genspark-ai/genoffice" };
upstream.engine = { commit, commitDate, packages: [...new Set([...WHOLE.map((d) => d.split("/")[1]), ...touchedPackages])].sort() };
if (ALL) upstream.renderer = { commit, commitDate };
writeFileSync(upstreamFile, JSON.stringify(upstream, null, 2) + "\n");

const patched = applyPatches(DEST);
console.log(`${written}개 파일 갱신, ${stale.length}개 삭제, 로컬 패치 ${patched}곳 적용. ORIGIN.md의 커밋·날짜를 갱신하고 pnpm test:genoffice를 돌리세요.`);
