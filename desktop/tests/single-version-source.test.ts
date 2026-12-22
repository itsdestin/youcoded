// The app's version is typed in ONE place: desktop/package.json (Destin, 2026-12-14: "i'd just like to stop having to
// write/maintain the version number in different places"). Everything else reads it, or is stamped from the release tag.
// This pins the readers so a second hand-typed copy cannot quietly come back.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '..', '..');
const read = (...p: string[]) => readFileSync(join(root, ...p), 'utf8');

describe('the app version lives only in desktop/package.json', () => {
  it('Android reads it and keeps no version literal of its own', () => {
    const gradle = read('app', 'build.gradle.kts');
    expect(gradle).toContain('rootProject.file("desktop/package.json")');
    expect(gradle).toMatch(/versionName = appVersionName/);
    expect(gradle).not.toMatch(/versionName = "/);
  });

  it('the iPhone build stamps it from package.json, so the project file keeps only placeholders', () => {
    expect(read('ios', 'build-resources.sh')).toMatch(/require\('\$DESKTOP\/package\.json'\)\.version/);
    const spec = read('ios', 'project.yml');
    expect(spec).toContain('MARKETING_VERSION: "0.0.0"');
    expect(spec).toContain('CURRENT_PROJECT_VERSION: "1"');
  });

  it('the Android workflows stamp package.json, never a version into build.gradle.kts', () => {
    for (const f of ['android-release.yml', 'android-test-build.yml']) {
      const wf = read('.github', 'workflows', f);
      expect(wf, f).toContain('desktop/package.json');
      expect(wf, f).not.toMatch(/s\/versionName/);
    }
  });

  it('the package-lock root mirrors package.json (npm install --package-lock-only keeps it so)', () => {
    const pkg = JSON.parse(read('desktop', 'package.json'));
    const lock = JSON.parse(read('desktop', 'package-lock.json'));
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages[''].version).toBe(pkg.version);
  });

  it('the workbench shows the real version, not a copy of it', () => {
    const shim = read('desktop', 'src', 'renderer', 'dev', 'workbench', 'mock', 'files.ts');
    expect(shim).toContain("import { APP_VERSION } from '../../../app-version'");
    expect(shim).not.toContain('"version": "1.3.0"');
  });
});
