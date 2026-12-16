// electron-builder afterPack 훅.
// 1) Next standalone(web/)을 직접 복사한다 — extraResources는 node_modules(pnpm 심링크 구조)를 버린다.
// 2) 앱과 편집기의 라이선스·저작권 고지를 별도 licenses/ 폴더에 보존한다.
// 3) macOS면 Electron 전용 entitlements로 ad-hoc 서명하고(sign-mac.js), provenance 속성을 떼어낸다(clean-sign-mac.sh).
//    dmg는 이 훅 뒤에 만들어지므로 설치 이미지에도 깨끗한 앱이 들어간다.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

module.exports = async function afterPack(context) {
  const { appOutDir, packager, electronPlatformName } = context;
  const appName = packager.appInfo.productFilename;
  const isMac = electronPlatformName === "darwin";
  const appDir = isMac ? path.join(appOutDir, `${appName}.app`) : appOutDir;
  const resDir = isMac ? path.join(appDir, "Contents", "Resources") : path.join(appOutDir, "resources");
  const src = path.join(__dirname, "..", "resources", "web");
  const dst = path.join(resDir, "web");
  // The desktop runs precompiled production routes. SWC's build-time download
  // fallback and its vendored tar are unused there and must not ship. Keep the
  // Next source installation intact for development/builds; do not patch vendor code.
  const buildOnlyPaths = [
    "node_modules/next/dist/compiled/tar",
    "node_modules/next/dist/lib/download-swc.js",
    "node_modules/next/dist/lib/download-swc.js.map",
    // images.unoptimized disables this unused native service in the built app.
    "node_modules/sharp",
    "node_modules/@img",
  ];
  const serverConfig = JSON.parse(fs.readFileSync(path.join(src, ".next", "required-server-files.json"), "utf8")).config;
  if (serverConfig.images?.unoptimized !== true) throw new Error("Rebuild frontend with images.unoptimized before excluding sharp from desktop");
  fs.rmSync(dst, { recursive: true, force: true });
  if (process.platform === "win32") {
    fs.cpSync(src, dst, {
      recursive: true,
      dereference: true,
      filter: (entry) => {
        const relative = path.relative(src, entry).split(path.sep).join("/");
        return !buildOnlyPaths.some((excluded) => relative === excluded || relative.startsWith(`${excluded}/`))
          && !/^node_modules\/\.pnpm\/(?:sharp@|@img\+sharp)/.test(relative);
      },
    });
  } else {
    // pnpm은 node_modules/<패키지>를 .pnpm/<패키지>@<버전…>/node_modules/<패키지>로 가는 링크로 둔다. rsync -l은 링크를 링크로 옮기므로
    // 겉 경로만 빼면 실제 파일은 .pnpm 아래에 그대로 실린다: 저장소 안의 실제 자리도 함께 뺀다.
    const storePaths = buildOnlyPaths
      .map((entry) => /^node_modules\/((?:@[^/]+\/)?[^/]+)\/(.+)$/.exec(entry))
      .filter(Boolean)
      .map(([, name, rest]) => `node_modules/.pnpm/${name.replace("/", "+")}@*/node_modules/${name}/${rest}`);
    execFileSync("rsync", ["-rlpt", ...[...buildOnlyPaths, ...storePaths].map((entry) => `--exclude=/${entry}`), "--exclude=/node_modules/.pnpm/sharp@*", "--exclude=/node_modules/.pnpm/@img+sharp*", `${src}/`, `${dst}/`]);
  }
  // 어느 플랫폼에서 어떻게 복사했든, 빼기로 한 것이 실렸으면 패키징을 멈춘다 (링크 구조가 바뀌어 제외 규칙이 빗나가는 일을 여기서 잡는다)
  const shipped = [];
  (function scan(dir, relative) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue; // 링크는 내용이 아니다: 가리키는 실제 자리를 본다
      if (/(?:^|\/)node_modules\/next\/dist\/(?:compiled\/tar|lib\/download-swc\.js(?:\.map)?)$/.test(rel) || /(?:^|\/)node_modules\/(?:sharp|@img\/sharp[^/]*)$/.test(rel)) shipped.push(rel); // @img/colour 같은 순수 JS는 해당 없음
      else if (entry.isDirectory()) scan(path.join(dir, entry.name), rel);
    }
  })(dst, "");
  if (shipped.length) throw new Error(`Build-only dependencies must not ship: ${shipped.join(", ")}`);
  // 뺀 패키지를 가리키던 링크는 갈 곳이 없어진다. 그대로 두면 macOS 서명이 그 링크를 따라가다 멈춘다: 뺀 것의 링크만 지우고,
  // 그 밖에 끊긴 링크가 있으면(복사가 무언가를 빠뜨렸다는 뜻이다) 패키징을 멈춘다.
  const dangling = [];
  (function prune(dir, relative) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        if (fs.existsSync(full)) continue;
        if (/(?:^|\/)node_modules\/(?:sharp|@img\/sharp[^/]*)$/.test(rel)) fs.rmSync(full);
        else dangling.push(rel);
      } else if (entry.isDirectory()) prune(full, rel);
    }
  })(dst, "");
  if (dangling.length) throw new Error(`Packaged web has links to files that were not copied: ${dangling.join(", ")}`);
  console.log(`  • web 복사       ${dst}`);
  const repoRoot = path.resolve(__dirname, "..", "..");
  const licenses = path.join(resDir, "licenses");
  const notices = [
    [path.join(repoRoot, "LICENSE"), "LICENSE"],
    [path.join(repoRoot, "NOTICE"), "NOTICE"],
  ];
  for (const vendor of ["genoffice-docx", "ieumoffice-hwp"]) {
    for (const name of ["LICENSE", "NOTICE", "NOTICE-upstream", "ORIGIN.md"]) {
      const relative = path.join("third_party", vendor, name);
      notices.push([path.join(repoRoot, relative), relative]);
    }
  }
  notices.push(
    [path.join(repoRoot, "third_party", "genoffice-docx", "packages", "docx-engine", "src", "vendor", "emf-converter", "LICENSE"), path.join("third_party", "emf-converter", "LICENSE")],
    [path.join(repoRoot, "third_party", "genoffice-docx", "packages", "docx-engine", "src", "vendor", "emf-converter", "README.md"), path.join("third_party", "emf-converter", "ORIGIN.md")],
    [path.join(src, "public", "rhwp", "LICENSE-rhwp.txt"), path.join("third_party", "rhwp", "LICENSE-studio.txt")],
    [path.join(src, "public", "rhwp", "THIRD-PARTY-LICENSES-rhwp.md"), path.join("third_party", "rhwp", "THIRD-PARTY-LICENSES.md")],
    [path.join(src, "public", "rhwp-core", "LICENSE"), path.join("third_party", "rhwp", "LICENSE-core.txt")],
  );
  for (const [source, relative] of notices) {
    const target = path.join(licenses, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target); // Missing attribution fails packaging instead of silently omitting it.
  }
  console.log(`  • 라이선스 고지  ${licenses}`);
  require("./collect-licenses.cjs").generate({ repoRoot, resourcesDir: resDir });
  if (isMac) {
    execFileSync("node", [path.join(__dirname, "sign-mac.js"), appDir, process.env.MAC_SIGN_IDENTITY || "-"], { stdio: "inherit" });
    execFileSync(path.join(__dirname, "clean-sign-mac.sh"), [appDir], { stdio: "inherit" });
  }
};
