// The Node inside the iPhone app is built without ICU: there is no `Intl`. One use of it while the backend starts and the app never
// gets past its first screen (the Mesh's automations did this; desktop and Android have `Intl`, so nothing else noticed).
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { MeshRuns } from '../src/main/automations/mesh-runs';
import { nextDue } from '../src/main/automations/schedule';
import { readStripped } from './helpers/guard-scope';

describe('the backend without Intl', () => {
  it('starts the Mesh automations and works out a time on its own clock', () => {
    const zone = 'Europe/Paris';
    vi.stubGlobal('Intl', undefined);
    vi.stubEnv('TZ', zone);
    try {
      expect(() => new MeshRuns({ mesh: { answerWith: () => undefined } } as never)).not.toThrow();
      expect(nextDue({ kind: 'schedule', every: 'day', at: '09:00' }, 0, zone)).toBeGreaterThan(0);
    } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
  });

  it('no new file of the backend uses Intl without having been looked at here', () => {
    const main = path.join(__dirname, '..', 'src', 'main');
    const users = (fs.readdirSync(main, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && /\bIntl\.[A-Z]/.test(readStripped(path.join(main, f)))).map((f) => f.split(path.sep).join('/'));
    // each of these asks `canReadOtherZones()` first
    expect(users.sort()).toEqual(['automations/mesh-runs.ts', 'automations/schedule.ts']);
  });
});
