#!/usr/bin/env node
// 엔진 차등 검사: DOCX 엔진(third_party/genoffice-docx)을 올리기 전과 후에, 같은 문서 묶음이 우리 편집기 경로에서 어떻게 달라지는지 본다.
//
//   node scripts/engine-diff.mjs --base <git ref> --corpus <폴더>[:<폴더>…] [--out <폴더>] [--show <n>]
//
// --base의 나무를 임시 worktree로 꺼내 덤프하고(옛 엔진), 지금 작업 폴더에서 다시 덤프한 뒤(새 엔진) 둘을 견준다.
// 무엇을 견주나 (frontend/scripts/engine-diff.dump.ts)
//   pm              블록 → ProseMirror 문서 (화면에 그려지는 것)
//   styleCss        문서 스타일 시트
//   saveUntouched   고치지 않고 저장했을 때 원본과 달라지는 zip 부분
//   plan            편집기를 거쳤을 때 "바뀌었다"고 보는 블록 수 (0이어야 원본 XML을 잃지 않는다)
// 차이는 JSON 경로의 꼴(배열 번호를 지운 것)로 묶어 센다. 0이 아닌 종료 코드는 내지 않는다: 차이는 사람이 읽고 판단한다.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..");
const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const base = opt("--base");
const corpus = opt("--corpus");
const show = Number(opt("--show", "6"));
if (!base || !corpus) {
  console.error("사용법: node scripts/engine-diff.mjs --base <git ref> --corpus <폴더>[:<폴더>…] [--out <폴더>] [--show <n>]");
  process.exit(2);
}
const out = path.resolve(opt("--out", mkdtempSync(path.join(os.tmpdir(), "engine-diff-"))));
const corpusAbs = corpus.split(path.delimiter).map((p) => path.resolve(p)).join(path.delimiter);

function dump(tree, label) {
  const dir = path.join(out, label);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const r = spawnSync("npx", ["vitest", "run", "--config", "vitest.enginediff.config.ts"], {
    cwd: path.join(tree, "frontend"),
    env: { ...process.env, ENGINE_DIFF_CORPUS: corpusAbs, ENGINE_DIFF_OUT: dir },
    encoding: "utf8",
  });
  if (r.status !== 0) {
    console.error(`${label} 덤프 실패:\n${(r.stdout + r.stderr).split("\n").slice(-25).join("\n")}`);
    process.exit(1);
  }
  return dir;
}

// 옛 나무: worktree + 지금의 node_modules·검사 도구
const worktree = path.join(out, "base-tree");
if (existsSync(worktree)) execFileSync("git", ["-C", ROOT, "worktree", "remove", "--force", worktree]);
execFileSync("git", ["-C", ROOT, "worktree", "add", "--detach", worktree, base], { stdio: "ignore" });
try {
  symlinkSync(path.join(ROOT, "frontend", "node_modules"), path.join(worktree, "frontend", "node_modules"));
  for (const rel of ["frontend/vitest.enginediff.config.ts", "frontend/scripts/engine-diff.dump.ts"]) cpSync(path.join(ROOT, rel), path.join(worktree, rel));
  const oldDir = dump(worktree, "old");
  const newDir = dump(ROOT, "new");
  report(oldDir, newDir);
} finally {
  execFileSync("git", ["-C", ROOT, "worktree", "remove", "--force", worktree]);
}

/** 두 JSON 값의 차이를 경로 목록으로. */
function diff(a, b, at, acc) {
  if (acc.length > 4000) return;
  if (a === b) return;
  const ta = a === null ? "null" : Array.isArray(a) ? "array" : typeof a;
  const tb = b === null ? "null" : Array.isArray(b) ? "array" : typeof b;
  if (ta !== tb || (ta !== "object" && ta !== "array")) {
    acc.push({ at, a, b });
    return;
  }
  if (ta === "array") {
    if (a.length !== b.length) acc.push({ at: `${at}.length`, a: a.length, b: b.length });
    for (let i = 0; i < Math.min(a.length, b.length); i++) diff(a[i], b[i], `${at}[${i}]`, acc);
    return;
  }
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (!(key in a)) acc.push({ at: `${at}.${key}`, a: undefined, b: b[key] });
    else if (!(key in b)) acc.push({ at: `${at}.${key}`, a: a[key], b: undefined });
    else diff(a[key], b[key], `${at}.${key}`, acc);
  }
}

function report(oldDir, newDir) {
  const index = JSON.parse(readFileSync(path.join(newDir, "index.json"), "utf8"));
  const groups = new Map();
  let same = 0;
  let differing = 0;
  const errors = [];
  for (const name of readdirSync(newDir).filter((n) => n.endsWith(".json") && n !== "index.json")) {
    const b = JSON.parse(readFileSync(path.join(newDir, name), "utf8"));
    const oldFile = path.join(oldDir, name);
    if (!existsSync(oldFile)) continue;
    const a = JSON.parse(readFileSync(oldFile, "utf8"));
    if (a.error || b.error) {
      if (a.error !== b.error) errors.push(`${b.file}\n      옛: ${a.error ?? "읽음"}\n      새: ${b.error ?? "읽음"}`);
      continue;
    }
    const acc = [];
    diff(a, b, "", acc);
    if (!acc.length) { same += 1; continue; }
    differing += 1;
    for (const d of acc) {
      // 배열 번호를 지워 같은 종류의 차이를 묶는다; 값이 생겼는지/없어졌는지/바뀌었는지도 구분한다
      const shape = d.at.replace(/\[\d+\]/g, "[]").replace(/^\./, "");
      const kind = d.a === undefined ? "+" : d.b === undefined ? "-" : "~";
      const key = `${kind} ${shape}`;
      if (!groups.has(key)) groups.set(key, { count: 0, files: new Set(), samples: [] });
      const g = groups.get(key);
      g.count += 1;
      g.files.add(b.file);
      if (g.samples.length < show) g.samples.push({ file: b.file, at: d.at, a: d.a, b: d.b });
    }
  }
  // 고친 저장의 document.xml: 문서마다 같은지만 세고, 다른 문서 목록을 남긴다 (자세한 비교는 덤프 폴더의 *.edited.xml)
  const editedDiffers = [];
  for (const id of Object.keys(index)) {
    const a = path.join(oldDir, `${id}.edited.xml`);
    const b = path.join(newDir, `${id}.edited.xml`);
    if (existsSync(a) && existsSync(b) && readFileSync(a, "utf8") !== readFileSync(b, "utf8")) editedDiffers.push(`${id} ${index[id]}`);
  }
  console.log(`모든 블록을 고친 뒤 저장한 본문 XML이 달라진 문서: ${editedDiffers.length}개`);
  for (const line of editedDiffers) console.log(`  * ${line}`);
  const total = Object.keys(index).length;
  console.log(`문서 ${total}개 · 같음 ${same} · 다름 ${differing} · 읽기 결과가 달라진 것 ${errors.length}`);
  for (const e of errors) console.log(`  ! ${e}`);
  const cut = (v) => { const s = JSON.stringify(v); return s === undefined ? "(없음)" : s.length > 150 ? s.slice(0, 150) + "…" : s; };
  for (const [key, g] of [...groups].sort((x, y) => y[1].files.size - x[1].files.size)) {
    console.log(`\n${key}   — ${g.count}곳, 문서 ${g.files.size}개`);
    for (const s of g.samples) console.log(`    ${s.file} ${s.at}\n        옛 ${cut(s.a)}\n        새 ${cut(s.b)}`);
  }
  console.log(`\n덤프: ${out}`);
}
