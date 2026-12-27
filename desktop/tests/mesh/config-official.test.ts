// Finding 9: test mode and the insecure key file must be impossible in any RELEASE build on every boot path, headless (the phone's) included.
// A release is stamped OFFICIAL_BUILD = true by every release workflow (scripts/stamp-official-build.mjs: desktop, Android and iPhone);
// config.ts and keystore.ts read that build-time constant, not `isPackaged` (headless is never packaged) and not the environment.
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/main/official-build', () => ({ OFFICIAL_BUILD: true }));
import { meshSwitch, MESH_SWITCH_FILE } from '../../src/main/mesh/config';
import { insecureTestSealer } from '../../src/main/mesh/keystore';
import { tmp } from './helpers';

describe('a stamped (official) build, unpackaged boot path as on the phone', () => {
  it('ignores YOUCODED_MESH and YOUCODED_MESH_TEST even when packaged is false', async () => {
    const d = tmp();
    expect(await meshSwitch({ userData: d, env: { YOUCODED_MESH: '1', YOUCODED_MESH_TEST: '1' }, packaged: false })).toEqual({ on: false, testMode: false });
  });
  it('honours the profile file but never grants test mode', async () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, MESH_SWITCH_FILE), '{"enabled": true}');
    expect(await meshSwitch({ userData: d, env: { YOUCODED_MESH_TEST: '1' }, packaged: false })).toEqual({ on: true, testMode: false });
  });
  it('the insecure plain-text sealer refuses even when told it is test mode', () => {
    expect(() => insecureTestSealer({ testMode: true })).toThrow();
  });
});

// Review 2, N11: the stamp FAILS OPEN (an unstamped build keeps environment-driven test mode available on a headless boot), so the build
// workflows themselves are checked: each release workflow must run the stamp step, and before anything that builds the app.
describe('release workflows stamp the build before they build it', () => {
  const dir = path.join(__dirname, '..', '..', '..', '.github', 'workflows');
  const have = fs.existsSync(dir);
  for (const [file, buildMarkers] of [['desktop-release.yml', ['npm run build', 'electron-builder', 'npm run dist']], ['android-release.yml', ['build-web-ui.sh', 'gradlew']], ['ios-testflight.yml', ['build-resources.sh']]] as const) {
    it.skipIf(!have)(`${file} runs stamp-official-build.mjs, and before any build step`, () => {
      const lines = fs.readFileSync(path.join(dir, file), 'utf8').split('\n');
      const stamp = lines.findIndex((l) => /^\s*run:\s*node\s+(desktop\/)?scripts\/stamp-official-build\.mjs/.test(l));
      expect(stamp, `${file} has no "run: node scripts/stamp-official-build.mjs" step`).toBeGreaterThan(-1);
      const firstBuild = lines.findIndex((l, i) => i !== stamp && /^\s*(run:|-\s*run:|\w.*)/.test(l) && !l.trim().startsWith('#') && buildMarkers.some((m) => l.includes(m)));
      if (firstBuild >= 0) expect(stamp, `${file} builds (line ${firstBuild + 1}) before it stamps (line ${stamp + 1})`).toBeLessThan(firstBuild);
    });
  }
});
