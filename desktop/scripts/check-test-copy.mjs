/**
 * Stops a test-copy build that could install over, or write into, the real YouCoded.
 * Usage: node scripts/check-test-copy.mjs [release-dir]   (after electron-builder.mesh-test.yml)
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const asar = require('@electron/asar');

export const APP_ID = 'com.youcoded.meshtest';
export const NAME = 'youcoded-mesh-test';

function find(dir, wanted, depth = 6, found = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.name === wanted) found.push(full);
    else if (e.isDirectory() && depth > 0) find(full, wanted, depth - 1, found);
  }
  return found;
}

/** Every reason this output is not safe to hand out; empty when it is. */
export function problems(releaseDir) {
  const bad = [];
  for (const file of fs.readdirSync(releaseDir)) {
    if (/\.(exe|msi|dmg|pkg|deb|rpm|pacman|AppImage)$/.test(file)) bad.push(`an installer was built: ${file}`);
  }
  if (!fs.readdirSync(releaseDir).some((f) => f.endsWith('.zip'))) bad.push('no zip was built');

  const config = path.join(releaseDir, 'builder-effective-config.yaml');
  // electron-builder writes this file only in a terminal outside CI, so it is checked when there and the
  // packaged app and program names below are what every build is held to.
  if (fs.existsSync(config) && !new RegExp(`^appId: ${APP_ID}$`, 'm').test(fs.readFileSync(config, 'utf8'))) bad.push('the app identity (appId) is not the test copy\'s');

  for (const unpacked of fs.readdirSync(releaseDir).filter((f) => /^win.*-unpacked$/.test(f))) {
    const programs = fs.readdirSync(path.join(releaseDir, unpacked)).filter((f) => f.endsWith('.exe'));
    if (!programs.includes('YouCoded Mesh test.exe') || programs.includes('YouCoded.exe')) bad.push(`${unpacked}: the program is ${programs.join(', ') || 'missing'}`);
  }

  for (const plist of find(releaseDir, 'Info.plist', 3)) {
    if (!/\.app[\\/]Contents[\\/]Info\.plist$/.test(plist)) continue;
    const id = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]*)<\/string>/.exec(fs.readFileSync(plist, 'utf8'))?.[1];
    if (id !== APP_ID) bad.push(`${plist}: identity is ${id}`);
  }

  const archives = find(releaseDir, 'app.asar');
  if (archives.length === 0) bad.push('no packaged app was found');
  for (const archive of archives) {
    const read = (inside) => asar.extractFile(archive, inside.split('/').join(path.sep)).toString('utf8');
    const pkg = JSON.parse(read('package.json'));
    if (pkg.name !== NAME) bad.push(`${archive}: package name is ${pkg.name}, so its data folder is not the test copy's`);
    if (pkg.youcodedTestCopy !== true) bad.push(`${archive}: the test-copy marker is missing`);

    // Ask the packaged code itself which folders it would use.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'check-test-copy-'));
    try {
      const module = path.join(tmp, 'test-copy.js');
      fs.writeFileSync(module, read('dist/main/test-copy.js'));
      const plan = require(module).testCopyPlan({ realHome: '/u/real', appData: '/u/appdata', platform: 'linux', env: {}, exists: () => false });
      if (plan.userData !== `/u/appdata/${NAME}`) bad.push(`${archive}: the data folder is ${plan.userData}`);
      if (plan.home === '/u/real' || plan.set.HOME !== plan.home || plan.set.USERPROFILE !== plan.home) bad.push(`${archive}: the home folder is the real one`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    if (!read('dist/main/test-copy.js').includes(`'${APP_ID}'`) || !read('dist/main/main.js').includes('TEST_COPY_APP_ID')) bad.push(`${archive}: the app does not run under the test copy's identity`);
    const boot = read('dist/main/bootstrap.js');
    const applied = boot.indexOf('applyTestCopy()');
    if (applied < 0 || applied > boot.indexOf('./single-instance')) bad.push(`${archive}: the test copy is not set up before the app starts`);
    if ((read('dist/main/update-service.js').match(/isTestCopy\)\(\)/g) ?? []).length < 5) bad.push(`${archive}: the updater is still the real app's`);
  }
  return bad;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const bad = problems(path.resolve(process.argv[2] ?? 'release'));
  if (bad.length) {
    console.error(`TEST COPY CHECK FAILED:\n  ${bad.join('\n  ')}`);
    process.exit(1);
  }
  console.log('Test copy check passed: own identity, own data and home folders, no updater, no installer.');
}
