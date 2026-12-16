// 패키지된 앱의 실행 파일·자원 폴더 위치 — Windows(win-unpacked\coredotdocs.exe)와 macOS(coredotdocs.app)에서 같게 쓴다.
// 스모크 테스트(smoke-app-win.cjs·smoke-mcp-win.cjs)가 쓴다. 파일 이름의 -win은 처음 만든 플랫폼의 흔적이다.
const fs = require('node:fs');
const path = require('node:path');

const desktop = path.resolve(__dirname, '..');
const isMac = process.platform === 'darwin';

function defaultTarget() {
  if (!isMac) return path.join(desktop, 'dist', 'win-unpacked', 'coredotdocs.exe');
  const dist = path.join(desktop, 'dist');
  const folder = fs.existsSync(dist) ? fs.readdirSync(dist).find((name) => /^mac/.test(name) && fs.existsSync(path.join(dist, name, 'coredotdocs.app'))) : null;
  return path.join(dist, folder || 'mac-arm64', 'coredotdocs.app');
}

/** 인자로 받은 경로(.exe, .app 또는 .app 안의 실행 파일) → { executable, resources, backendExecutable } */
function packagedPaths(argument) {
  let executable = path.resolve(argument || defaultTarget());
  if (isMac && executable.endsWith('.app')) executable = path.join(executable, 'Contents', 'MacOS', 'coredotdocs');
  const resources = isMac ? path.resolve(path.dirname(executable), '..', 'Resources') : path.join(path.dirname(executable), 'resources');
  const backendDirectory = path.join(resources, 'backend', 'editor-server');
  return { desktop, executable, resources, backendDirectory, backendExecutable: path.join(backendDirectory, isMac ? 'editor-server' : 'editor-server.exe') };
}

function assertSupportedPlatform() {
  if (process.platform !== 'win32' && process.platform !== 'darwin') throw new Error(`This smoke test runs on Windows and macOS (got ${process.platform})`);
}

module.exports = { packagedPaths, assertSupportedPlatform, isMac };
