import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export function normalizeSemver(raw) {
  const normalized = String(raw || '').trim().replace(/^v/i, '');
  if (!SEMVER_PATTERN.test(normalized)) {
    throw new Error(`Invalid SemVer version: "${raw}". Expected e.g. 1.0.5 or v1.0.5`);
  }
  return normalized;
}

function replaceJsonVersion(filePath, version) {
  const raw = readFileSync(filePath, 'utf8');
  const next = raw.replace(/^(\s*"version"\s*:\s*")([^"\r\n]+)(")/m, `$1${version}$3`);
  const parsed = JSON.parse(next);
  assert.equal(parsed.version, version, `Failed to update version in ${filePath}`);
  writeFileSync(filePath, next, 'utf8');
}

function replaceCargoPackageVersion(filePath, version) {
  const raw = readFileSync(filePath, 'utf8');
  const next = raw.replace(
    /(\[package\][\s\S]*?^version\s*=\s*")([^"\r\n]+)(")/m,
    `$1${version}$3`
  );
  const normalized = next.replaceAll('\r\n', '\n');
  assert.match(
    normalized,
    new RegExp(`^\\[package\\][\\s\\S]*?^version\\s*=\\s*"${version.replaceAll('.', '\\.')}"`, 'm'),
    `Failed to update [package] version in ${filePath}`
  );
  writeFileSync(filePath, next, 'utf8');
}

export function syncDesktopVersions({
  rootDir = fileURLToPath(new URL('../', import.meta.url)),
  version,
  includePackageJson = false
} = {}) {
  const cleanVersion = normalizeSemver(version);
  const updated = [];

  const tauriConf = path.join(rootDir, 'src-tauri', 'tauri.conf.json');
  replaceJsonVersion(tauriConf, cleanVersion);
  updated.push(tauriConf);

  const cargoToml = path.join(rootDir, 'src-tauri', 'Cargo.toml');
  replaceCargoPackageVersion(cargoToml, cleanVersion);
  updated.push(cargoToml);

  if (includePackageJson) {
    for (const rel of ['package.json', path.join('web', 'package.json')]) {
      const pkgPath = path.join(rootDir, rel);
      replaceJsonVersion(pkgPath, cleanVersion);
      updated.push(pkgPath);
    }
  }

  return { version: cleanVersion, updated };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const includePackageJson = args.includes('--all');
  const rawVersion = args.find((arg) => !arg.startsWith('-'));
  if (!rawVersion) {
    console.error('Usage: node scripts/sync-version.mjs <version> [--all]');
    process.exit(1);
  }
  const res = syncDesktopVersions({ version: rawVersion, includePackageJson });
  console.log(`Synced version ${res.version} across ${res.updated.length} file(s).`);
}
