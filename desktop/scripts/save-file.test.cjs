const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { copyForBackup } = require("../save-file");

function scratch() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cdd-save-"));
}

test("보관본은 원본과 같은 바이트다", () => {
  const dir = scratch();
  const from = path.join(dir, "문서.hwpx");
  fs.writeFileSync(from, Buffer.from([0x50, 0x4b, 3, 4, 5]));
  assert.equal(copyForBackup(from, `${from}.bak`), "copy");
  assert.deepEqual(fs.readFileSync(`${from}.bak`), fs.readFileSync(from));
  fs.rmSync(dir, { recursive: true });
});

test("copyFile을 거절하는 폴더(네트워크 공유)에서는 읽어서 쓴다", (t) => {
  const dir = scratch();
  const from = path.join(dir, "문서.docx");
  fs.writeFileSync(from, "PK original");
  t.mock.method(fs, "copyFileSync", () => {
    throw Object.assign(new Error("ENOTSUP: operation not supported on socket, copyfile"), { code: "ENOTSUP" });
  });
  assert.equal(copyForBackup(from, `${from}.bak`), "read-write");
  assert.equal(fs.readFileSync(`${from}.bak`, "utf8"), "PK original");
  fs.rmSync(dir, { recursive: true });
});

test("읽어서 쓰기도 실패하면 반쯤 쓴 보관본을 남기지 않고 처음의 오류를 던진다", (t) => {
  const dir = scratch();
  const from = path.join(dir, "문서.hwp");
  fs.writeFileSync(from, "data");
  const bak = `${from}.bak`;
  t.mock.method(fs, "copyFileSync", () => {
    throw Object.assign(new Error("EPERM: copyfile"), { code: "EPERM" });
  });
  const realWrite = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (file, data) => {
    realWrite(file, String(data).slice(0, 1)); // 반쯤 쓰고
    throw Object.assign(new Error("ENOSPC: no space left"), { code: "ENOSPC" });
  });
  assert.throws(() => copyForBackup(from, bak), /EPERM/);
  assert.equal(fs.existsSync(bak), false);
  assert.equal(fs.readFileSync(from, "utf8"), "data"); // 원본은 그대로
  fs.rmSync(dir, { recursive: true });
});
