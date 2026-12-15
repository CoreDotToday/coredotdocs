// 디스크에 쓰기 전의 보관본 만들기 — Electron에 기대지 않는 부분만 따로 두어 node --test로 검사한다 (scripts/save-file.test.cjs).
const fs = require("node:fs");

/**
 * `from`을 `to`로 복사한다. fs.copyFile은 운영체제의 복제 호출(clonefile·copy_file_range·CopyFileW)을 쓰는데, 일부 네트워크 공유(SMB·NFS)와
 * 클라우드 동기화 폴더는 그 호출을 거절한다(ENOTSUP·EPERM·EINVAL 등) — 그러면 보관본을 못 만들어 저장 자체가 막힌다.
 * 그때는 읽어서 쓴다. 그것도 실패하면 반쯤 쓴 보관본을 지우고 처음의 오류를 던진다(부르는 쪽은 저장을 멈춘다).
 */
function copyForBackup(from, to) {
  try {
    fs.copyFileSync(from, to);
    return "copy";
  } catch (copyError) {
    try {
      fs.writeFileSync(to, fs.readFileSync(from));
      return "read-write";
    } catch {
      try {
        fs.rmSync(to, { force: true });
      } catch {}
      throw copyError;
    }
  }
}

module.exports = { copyForBackup };
