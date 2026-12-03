import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url));
const text = (file) => read(file).toString('utf8').replaceAll('\r\n', '\n');
const json = (file) => JSON.parse(text(file));

const config = json('src-tauri/tauri.conf.json');
const capability = json('src-tauri/capabilities/default.json');
assert.equal(config.build.frontendDist, '../web/public');
assert.ok(existsSync(new URL('../web/public/index.html', import.meta.url)));
assert.equal(config.bundle.resources, undefined);
assert.equal(config.bundle.active, true);
assert.equal(config.bundle.targets, 'all');
assert.deepEqual(config.app.windows, []);
assert.deepEqual(config.app.security.capabilities, [capability.identifier]);
assert.equal(config.app.withGlobalTauri, false);
assert.deepEqual(capability.windows, ['main']);
assert.deepEqual(capability.remote.urls, ['http://127.0.0.1:*/*']);
assert.equal(capability.local, false);
assert.deepEqual(capability.permissions, ['allow-desktop-context', 'allow-select-workdir']);
console.log('Tauri config and capability JSON checks passed.');

const cargo = text('src-tauri/Cargo.toml');
const cargoVersionMatch = cargo.match(/^\[package\]\nname = "agent-flow-editor"\nversion = "(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)"/m);
assert.ok(cargoVersionMatch, 'Expected valid SemVer version in src-tauri/Cargo.toml');
assert.equal(config.version, cargoVersionMatch[1], 'src-tauri/tauri.conf.json version must match src-tauri/Cargo.toml version');
assert.match(cargo, /^tauri-build = \{ version = "2",/m);
assert.match(cargo, /^tauri = \{ version = "2",/m);
assert.match(cargo, /^tauri-plugin-dialog = "2"$/m);
assert.match(cargo, /^serde = .*\["derive"\]/m);
assert.match(cargo, /\[target\.'cfg\(unix\)'\.dependencies\]\nlibc = "0\.2"/);
assert.match(cargo, /\[target\.'cfg\(windows\)'\.dependencies\]\nwindows-sys = /);

const rustFiles = readdirSync(new URL('../src-tauri/src/', import.meta.url))
  .filter(file => file.endsWith('.rs'));
assert.ok(rustFiles.includes('http_server.rs'));
assert.ok(!rustFiles.includes('backend.rs'));
for (const file of rustFiles) {
  const source = text(`src-tauri/src/${file}`);
  assert.doesNotMatch(source, /AFE_DESKTOP_READY|desktop-resources|desktop-server\.js/);
}
const lib = text('src-tauri/src/lib.rs');
const build = text('src-tauri/build.rs');
for (const permission of capability.permissions) {
  const command = permission.slice(6).replaceAll('-', '_');
  assert.match(build, new RegExp(`"${command}"`));
  assert.match(lib, new RegExp(`fn ${command}\\(`));
  assert.match(lib, new RegExp(`generate_handler!\\[[^\\]]*\\b${command}\\b`));
}
for (const hook of ['mod http_server;', 'mod process_tree;', 'WebviewUrl::External(', '.disable_drag_drop_handler()', '.on_navigation(', 'RunEvent::Exit', 'tauri_plugin_dialog::init()']) {
  assert.ok(lib.includes(hook), `Missing ${hook}`);
}
assert.ok(text('src-tauri/src/main.rs').includes('agent_flow_editor_lib::run()'));
assert.match(lib, /axum::serve\(/);
assert.ok(text('web/desktop-server.js').includes('AFE_DESKTOP_READY '));
assert.ok(text('web/public/js/desktop-bridge.js').includes("tauri.invoke('select_workdir')"));
console.log(`Cargo manifest, Tauri command wiring and runtime boundaries in ${rustFiles.length} Rust files checked.`);

const workflow = text('.github/workflows/build-desktop.yml');
for (const line of workflow.split('\n')) {
  assert.doesNotMatch(line, /^ *\t/, 'YAML indentation contains a tab');
  assert.equal(line.match(/^ */)[0].length % 2, 0, 'YAML indentation must use two spaces');
}
for (const required of [/^on:\n  workflow_dispatch:/m, /^  push:\n    tags:\n      - 'v\*'/m, /^jobs:\n  web-tests:/m, /^  release:\n    needs: build/m,
  /os: windows-latest\n {12}platform: windows/, /os: macos-latest\n {12}platform: macos/, /os: ubuntu-22\.04\n {12}platform: linux/,
  /libwebkit2gtk-4\.1-dev/, /libayatana-appindicator3-dev/, /uses: actions\/setup-node@v4/, /uses: dtolnay\/rust-toolchain@stable/,
  /uses: swatinem\/rust-cache@v2/, /node scripts\/sync-version\.mjs/, /uses: actions\/upload-artifact@v4/, /gh release create[^\n]*--verify-tag/]) {
  assert.match(workflow, required);
}
assert.doesNotMatch(workflow, /gh release create[^\n]*--draft/);
const steps = ['npm test --prefix web', 'cargo test --manifest-path src-tauri/Cargo.toml', 'node scripts/sync-version.mjs', 'cargo tauri build', 'uses: actions/upload-artifact@v4'];
let previous = -1;
for (const step of steps) {
  const position = workflow.indexOf(step);
  assert.ok(position > previous, `Missing or misplaced workflow step: ${step}`);
  previous = position;
}
console.log('Workflow indentation, matrix, trigger, prerequisites and build order checked.');

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
function assertPng(png, size) {
  assert.deepEqual(png.subarray(0, 8), pngSignature);
  assert.equal(png.toString('ascii', 12, 16), 'IHDR');
  assert.equal(png.readUInt32BE(16), size);
  assert.equal(png.readUInt32BE(20), size);
  assert.equal(png.readUInt16BE(24), 0x0806, 'Expected 8-bit RGBA');
  const imageChunks = [];
  let offset = 8;
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT') imageChunks.push(png.subarray(offset + 8, offset + 8 + length));
    offset += 12 + length;
    if (type === 'IEND') break;
  }
  assert.equal(offset, png.length);
  assert.equal(inflateSync(Buffer.concat(imageChunks)).length, size * (size * 4 + 1));
}

const icons = 'src-tauri/icons/';
const sizes = { '32x32.png': 32, '128x128.png': 128, '128x128@2x.png': 256, 'icon.png': 512 };
assert.deepEqual(new Set(config.bundle.icon), new Set([...Object.keys(sizes), 'icon.icns', 'icon.ico'].map((name) => `icons/${name}`)));
for (const [name, size] of Object.entries(sizes)) assertPng(read(icons + name), size);
const ico = read(icons + 'icon.ico');
assert.equal(ico.readUInt32LE(), 0x00010000);
assert.equal(ico.readUInt16LE(4), 5);
for (const [entry, size] of [16, 32, 48, 128, 256].entries()) {
  const index = 6 + 16 * entry;
  assert.equal(ico[index] || 256, size);
  assert.equal(ico[index + 1] || 256, size);
  const offset = ico.readUInt32LE(index + 12);
  assertPng(ico.subarray(offset, offset + ico.readUInt32LE(index + 8)), size);
}
const icns = read(icons + 'icon.icns');
assert.equal(icns.toString('ascii', 0, 4), 'icns');
assert.equal(icns.readUInt32BE(4), icns.length);
let offset = 8;
for (const [type, size] of [['icp5', 32], ['ic07', 128], ['ic08', 256], ['ic09', 512], ['ic10', 1024]]) {
  const next = offset + icns.readUInt32BE(offset + 4);
  assert.equal(icns.toString('ascii', offset, offset + 4), type);
  assertPng(icns.subarray(offset + 8, next), size);
  offset = next;
}
assert.equal(offset, icns.length);
console.log('Four PNG files, five ICO frames and five ICNS frames checked.');

const scripts = ['scripts/generate-desktop-icons.mjs', 'scripts/check-desktop.mjs', 'scripts/sync-version.mjs',
  'web/desktop-server.js', 'web/public/js/desktop-bridge.js', 'web/public/js/app.js', 'web/tests/desktop-bridge.test.js', 'web/tests/desktop-server.test.js'];
for (const script of scripts) {
  const result = spawnSync(process.execPath, ['--check', script], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, `${script}: ${result.stderr || result.error || 'node --check failed'}`);
}
console.log(`node --check passed for all ${scripts.length} JavaScript files in this change.`);
