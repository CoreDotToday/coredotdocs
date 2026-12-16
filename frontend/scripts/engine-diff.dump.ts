// 엔진 차등 검사의 덤프 단계 (scripts/engine-diff.mjs가 옛 나무와 새 나무에서 한 번씩 돌린다).
// DOCX 묶음의 각 문서를 이 나무의 엔진으로 읽고, 우리 편집기가 실제로 쓰는 경로(변환 → 저장 계획 → 저장)의 결과를 JSON으로 적는다.
// 엔진만 올리고 렌더러는 그대로 둘 때, 타입 검사로는 드러나지 않는 "뜻이 바뀐 필드"를 여기서 잡는다.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import { it } from "vitest";
import { parseDocx, readSections, saveDocx, type SaveBlock } from "@genoffice/docx-engine";
import { blocksToPmDoc, pmDocOptions, pmDocToSavePlan, type PmNode } from "@genoffice/docs-renderer/editor/convert";
import { docStyleCss } from "@genoffice/docs-renderer/doc-style-css";

const CORPUS = (process.env.ENGINE_DIFF_CORPUS ?? "").split(path.delimiter).filter(Boolean);
const OUT = process.env.ENGINE_DIFF_OUT ?? "";

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (name.toLowerCase().endsWith(".docx") && !name.startsWith("~$")) out.push(p);
  }
  return out;
}

const sha = (data: string | Uint8Array) => createHash("sha1").update(data).digest("hex").slice(0, 16);

/** 키 순서를 고정하고, 긴 문자열(그림 data URL 등)은 길이+해시로 줄인다. */
function stable(value: unknown): unknown {
  if (typeof value === "string") return value.length > 240 ? `<${value.length}자 ${sha(value)}>` : value;
  if (Array.isArray(value)) return value.map(stable);
  if (value instanceof Map) return stable(Object.fromEntries(value));
  if (value instanceof Set) return stable([...value]);
  if (value instanceof Uint8Array) return `<bytes ${value.length} ${sha(value)}>`;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as object).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined && typeof v !== "function") out[key] = stable(v);
    }
    return out;
  }
  return value;
}

async function partHashes(bytes: Uint8Array): Promise<Record<string, string>> {
  const zip = await JSZip.loadAsync(bytes);
  const out: Record<string, string> = {};
  for (const name of Object.keys(zip.files).sort()) {
    if (zip.files[name].dir) continue;
    out[name] = sha(await zip.files[name].async("uint8array"));
  }
  return out;
}

/** 노드 안의 마지막 글자 노드 끝에 표식을 붙인다 (그 블록을 "고친 것"으로 만든다). 글자가 없으면 false. */
function markFirstText(node: PmNode): boolean {
  const kids = (node.content ?? []) as PmNode[];
  for (let i = kids.length - 1; i >= 0; i--) {
    const kid = kids[i] as PmNode & { text?: string };
    if (kid.type === "text" && typeof kid.text === "string" && kid.text.length > 0) {
      kid.text += "\u2038";
      return true;
    }
    if (markFirstText(kid)) return true;
  }
  return false;
}

it("dump", async () => {
  if (!CORPUS.length || !OUT) throw new Error("ENGINE_DIFF_CORPUS와 ENGINE_DIFF_OUT을 주어야 합니다.");
  mkdirSync(OUT, { recursive: true });
  const index: Record<string, string> = {};
  for (const root of CORPUS) {
    for (const file of walk(root).sort()) {
      const key = path.relative(root, file).split(path.sep).join("/");
      const id = `${sha(root + "\0" + key)}`;
      index[id] = `${path.basename(root)}:${key}`;
      const record: Record<string, unknown> = { file: index[id] };
      try {
        const bytes = new Uint8Array(readFileSync(file));
        const model = await parseDocx(bytes, { expandAltChunks: true });
        const visible = model.blocks.filter((b) => !b.hidden);
        const sections = readSections(model);
        const pm = blocksToPmDoc(visible, sections, pmDocOptions(model)) as PmNode;
        record.blockCount = visible.length;
        record.sections = stable(sections);
        record.pm = stable(pm);
        record.styleCss = docStyleCss(model);
        const input = await partHashes(bytes);
        // (1) 아무것도 고치지 않은 저장: 원본과 다른 부분이 무엇인가
        const untouched: SaveBlock[] = visible.filter((b) => b.docxIndex !== null).map((b) => ({ kind: "original", docxIndex: b.docxIndex as number }));
        const saved = await partHashes(await saveDocx(model, untouched, {}));
        record.saveUntouched = { changedParts: Object.keys(saved).filter((n) => saved[n] !== input[n]).sort(), droppedParts: Object.keys(input).filter((n) => !(n in saved)).sort() };
        // (2) 편집기를 거친 저장: 고치지 않았는데 "바뀌었다"고 보는 블록이 있는가 (있으면 그 블록을 다시 만들어 원본 XML을 잃는다)
        const plan = pmDocToSavePlan(pm, model.blocks);
        record.plan = { changed: plan.changedCount, deleted: plan.deletedCount, kinds: plan.saveBlocks.map((b) => b.kind).join("").replace(/original/g, "o").replace(/generated/g, "G") };
        const viaEditor = await partHashes(await saveDocx(model, plan.saveBlocks, { newPictures: Object.keys(plan.newPictures).length > 0 ? plan.newPictures : undefined }));
        record.saveViaEditor = { document: viaEditor["word/document.xml"], sameAsUntouched: viaEditor["word/document.xml"] === saved["word/document.xml"] };
        // (3) 모든 블록을 한 글자씩 고친 저장: 다시 만든 XML이 엔진에 따라 어떻게 달라지는가 (고친 문단에서 잃는 것이 있는지)
        const edited = JSON.parse(JSON.stringify(pm)) as PmNode;
        let touched = 0;
        for (const node of edited.content ?? []) if (markFirstText(node)) touched += 1;
        const editedPlan = pmDocToSavePlan(edited, model.blocks);
        const editedBytes = await saveDocx(model, editedPlan.saveBlocks, { newPictures: Object.keys(editedPlan.newPictures).length > 0 ? editedPlan.newPictures : undefined });
        const editedZip = await JSZip.loadAsync(editedBytes);
        record.edited = { touched, changed: editedPlan.changedCount };
        writeFileSync(path.join(OUT, `${id}.edited.xml`), await editedZip.files["word/document.xml"].async("string"));
      } catch (err) {
        record.error = String(err instanceof Error ? err.message : err).slice(0, 300);
      }
      writeFileSync(path.join(OUT, `${id}.json`), JSON.stringify(record, null, 1));
    }
  }
  writeFileSync(path.join(OUT, "index.json"), JSON.stringify(index, null, 1));
}, 600_000);
