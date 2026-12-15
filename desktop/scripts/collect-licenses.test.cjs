const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { verifyInventory, verifyBackendSnapshot, verifyPublicWasm, runtimeInventoryFor, verifyRuntimeInventory, canonical } = require('./collect-licenses.cjs');
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cdd-license-test-'));
  t.after(() => {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function inventory() {
  const text = 'Retain the actual upstream copyright and license text.';
  return { schemaVersion: 1, component: 'test', wasmSha256: sha('reviewed-wasm'),
    packages: [{ name: 'example', version: '1', license: 'MIT', source: 'https://example.com/source', noticeTexts: { LICENSE: sha(text) } }],
    texts: { [sha(text)]: text } };
}

test('native inventory verifies reviewed source bytes and rejects a changed WASM', (t) => {
  const file = path.join(temporary(t), 'engine.wasm');
  fs.writeFileSync(file, 'reviewed-wasm');
  verifyInventory(inventory(), file);
  fs.writeFileSync(file, 'different-binary');
  assert.throws(() => verifyInventory(inventory(), file), /stale/);
});

test('native inventory rejects changed license text and unresolved references', () => {
  const changed = inventory();
  changed.texts[Object.keys(changed.texts)[0]] += 'edited';
  assert.throws(() => verifyInventory(changed), /Corrupt license/);
  const missing = inventory();
  missing.packages[0].noticeTexts.LICENSE = '0'.repeat(64);
  assert.throws(() => verifyInventory(missing), /Unresolved native notice/);
});

test('native component cannot silently omit provenance or all notices', () => {
  const missing = inventory();
  delete missing.packages[0].source;
  assert.throws(() => verifyInventory(missing), /provenance/);
  const empty = inventory();
  empty.packages[0].noticeTexts = {};
  assert.throws(() => verifyInventory(empty), /Missing native notices/);
});

function backend(t) {
  const dir = temporary(t);
  fs.writeFileSync(path.join(dir, 'editor-server.exe'), 'built-backend');
  fs.writeFileSync(path.join(dir, 'license-build.json'), '{}');
  return { dir, snapshot: { schemaVersion: 1, sourceLockSha256: 'lock-digest',
    bundleFiles: { 'editor-server.exe': { sha256: sha('built-backend') } } } };
}

test('backend snapshot rejects copied binaries from a different build', (t) => {
  const { dir, snapshot } = backend(t);
  verifyBackendSnapshot(snapshot, dir, 'lock-digest');
  fs.writeFileSync(path.join(dir, 'editor-server.exe'), 'stale-backend');
  assert.throws(() => verifyBackendSnapshot(snapshot, dir, 'lock-digest'), /differs/);
});

test('backend snapshot rejects unreviewed extra files and changed lock', (t) => {
  const { dir, snapshot } = backend(t);
  assert.throws(() => verifyBackendSnapshot(snapshot, dir, 'new-lock'), /Stale/);
  fs.writeFileSync(path.join(dir, 'unexpected.dll'), 'unreviewed');
  assert.throws(() => verifyBackendSnapshot(snapshot, dir, 'lock-digest'), /unreviewed/);
});

test('backend snapshot rejects paths outside the app bundle', (t) => {
  const { dir, snapshot } = backend(t);
  snapshot.bundleFiles['../outside'] = { sha256: sha('outside') };
  assert.throws(() => verifyBackendSnapshot(snapshot, dir, 'lock-digest'), /escapes/);
});

test('public WASM validation checks copied assets, including hashed asset names', (t) => {
  const dir = temporary(t);
  const core = sha('core'), canvas = sha('canvas');
  fs.writeFileSync(path.join(dir, 'rhwp_bg-asset.wasm'), 'core');
  fs.writeFileSync(path.join(dir, 'canvaskit-asset.wasm'), 'canvas');
  verifyPublicWasm(dir, core, canvas);
  fs.writeFileSync(path.join(dir, 'rhwp_bg-asset.wasm'), 'old-core');
  assert.throws(() => verifyPublicWasm(dir, core, canvas), /Unreviewed/);
});

test('public WASM validation rejects incomplete and additional engines', (t) => {
  const dir = temporary(t), core = sha('core'), canvas = sha('canvas');
  fs.writeFileSync(path.join(dir, 'core.wasm'), 'core');
  assert.throws(() => verifyPublicWasm(dir, core, canvas), /does not match/);
  fs.writeFileSync(path.join(dir, 'canvas.wasm'), 'canvas');
  fs.writeFileSync(path.join(dir, 'extra.wasm'), 'unknown');
  assert.throws(() => verifyPublicWasm(dir, core, canvas), /Unreviewed/);
});

// ── Python runtime notices per platform ──────────────────────────────────────────────────────────────────────────
// Windows x64 is the reviewed base file. Any other platform has its own file and packaging stops until the owner
// marked it reviewed; the review covers exactly the content it was given.

function runtimeContent() {
  const text = 'Actual upstream notice.';
  return { schemaVersion: 1, component: 'test runtime', runtimeVersion: '3.13.18', runtimeBuild: '20261026',
    nativeVersions: { openssl: '3.5.9' }, runtimeBinarySha256: { 'darwin-arm64': { 'lib/libpython3.13.dylib': sha('reviewed-runtime') } },
    packages: [{ name: 'OpenSSL', version: '3.5.9', license: 'Apache-2.0', source: 'https://example.com/openssl', noticeTexts: { LICENSE: sha(text) } }],
    texts: { [sha(text)]: text } };
}
const digestOf = (content) => sha(Buffer.from(canonical(content)));
function licensesDir(t, review, content = runtimeContent()) {
  const dir = temporary(t);
  fs.writeFileSync(path.join(dir, 'python-runtime-3.13.18.json'), JSON.stringify({ ...runtimeContent(), runtimeBinarySha256: { 'win32-x64': { 'python313.dll': sha('dll') } } }));
  if (review !== undefined) fs.writeFileSync(path.join(dir, 'python-runtime-3.13.18-darwin-arm64.json'), JSON.stringify({ ...content, review }));
  return dir;
}

test('a platform without its own runtime inventory stops packaging', (t) => {
  assert.throws(() => runtimeInventoryFor(licensesDir(t), '3.13.18', 'darwin-arm64'), /need a reviewed darwin-arm64 runtime inventory/);
  assert.throws(() => runtimeInventoryFor(licensesDir(t), '3.13.18', 'linux-x64'), /need a reviewed linux-x64 runtime inventory/);
});

test('a draft runtime inventory stops packaging: preparing it is not reviewing it', (t) => {
  const draft = { status: 'draft', contentSha256: digestOf(runtimeContent()) };
  assert.throws(() => runtimeInventoryFor(licensesDir(t, draft), '3.13.18', 'darwin-arm64'), /is a draft \(review status "draft"\)/);
  assert.throws(() => runtimeInventoryFor(licensesDir(t, null), '3.13.18', 'darwin-arm64'), /review status "none"/);
});

test('a review must name who and when, and covers exactly the content it was given', (t) => {
  const digest = digestOf(runtimeContent());
  assert.throws(() => runtimeInventoryFor(licensesDir(t, { status: 'reviewed', contentSha256: digest }), '3.13.18', 'darwin-arm64'), /names no reviewer/);
  const review = { status: 'reviewed', reviewedBy: 'owner', reviewedOn: '2026-12-20', contentSha256: digest };
  assert.equal(runtimeInventoryFor(licensesDir(t, review), '3.13.18', 'darwin-arm64').review.reviewedBy, 'owner');
  const changed = runtimeContent();
  changed.packages[0].license = 'MIT'; // edited after the review
  assert.throws(() => runtimeInventoryFor(licensesDir(t, review, changed), '3.13.18', 'darwin-arm64'), /changed after it was reviewed/);
});

test('the Windows base inventory needs no review record and is not replaced by a platform file', (t) => {
  const inventory = runtimeInventoryFor(licensesDir(t, { status: 'draft' }), '3.13.18', 'win32-x64');
  assert.deepEqual(Object.keys(inventory.runtimeBinarySha256), ['win32-x64']);
});

test('the review digest is the one the Python tooling computes (sorted keys, default separators, UTF-8)', () => {
  assert.equal(canonical({ b: [1, 'x'], a: { 'ㄱ': null, z: true } }), '{"a": {"z": true, "ㄱ": null}, "b": [1, "x"]}');
});

function builtFrom(binaries) {
  return { runtime: { version: '3.13.18' }, runtimeBuild: '20261026', nativeVersions: { openssl: '3.5.9', zlib: '1.2.12' }, runtimeBinarySha256: binaries };
}

test('off Windows the build must come from exactly the reviewed runtime binaries', (t) => {
  const inventory = runtimeContent();
  const dir = temporary(t);
  verifyRuntimeInventory(inventory, builtFrom({ 'lib/libpython3.13.dylib': sha('reviewed-runtime') }), 'darwin-arm64', dir);
  assert.throws(() => verifyRuntimeInventory(inventory, builtFrom({ 'lib/libpython3.13.dylib': sha('another-build') }), 'darwin-arm64', dir), /does not match reviewed runtime: lib\/libpython3\.13\.dylib/);
  assert.throws(() => verifyRuntimeInventory(inventory, builtFrom({}), 'darwin-arm64', dir), /does not match reviewed runtime/);
  assert.throws(() => verifyRuntimeInventory(inventory, builtFrom(undefined), 'darwin-arm64', dir), /does not match reviewed runtime/);
  // a runtime library the review never saw
  assert.throws(() => verifyRuntimeInventory(inventory, builtFrom({ 'lib/libpython3.13.dylib': sha('reviewed-runtime'), 'lib/libtcl9.0.dylib': sha('tcl') }), 'darwin-arm64', dir), /libtcl9\.0\.dylib/);
});

test('runtime version, build and native library versions must be the reviewed ones on every platform', (t) => {
  const inventory = runtimeContent();
  const dir = temporary(t);
  const built = builtFrom({ 'lib/libpython3.13.dylib': sha('reviewed-runtime') });
  assert.throws(() => verifyRuntimeInventory(inventory, { ...built, runtimeBuild: '20261211' }, 'darwin-arm64', dir), /stale/);
  assert.throws(() => verifyRuntimeInventory(inventory, { ...built, nativeVersions: { openssl: '3.5.10' } }, 'darwin-arm64', dir), /openssl version does not match/);
  assert.throws(() => verifyRuntimeInventory(inventory, built, 'linux-x64', dir), /need a reviewed linux-x64/);
});

test('on Windows the bundled runtime DLLs themselves are compared, as before', (t) => {
  const dir = temporary(t);
  fs.mkdirSync(path.join(dir, '_internal'));
  fs.writeFileSync(path.join(dir, '_internal', 'python313.dll'), 'dll');
  const inventory = { ...runtimeContent(), runtimeBinarySha256: { 'win32-x64': { 'python313.dll': sha('dll') } } };
  const built = { runtime: { version: '3.13.18' }, runtimeBuild: '20261026', nativeVersions: { openssl: '3.5.9' } };
  verifyRuntimeInventory(inventory, built, 'win32-x64', dir);
  fs.writeFileSync(path.join(dir, '_internal', 'python313.dll'), 'another runtime');
  assert.throws(() => verifyRuntimeInventory(inventory, built, 'win32-x64', dir), /does not match reviewed runtime: python313\.dll/);
});

