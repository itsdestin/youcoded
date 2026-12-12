// A setup step noted while another milestone is mid-send must go out in the same run,
// not wait for the next daily check (up to 3 hours).
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const home = vi.hoisted(() => require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'an-')));
vi.mock('node:os', async (orig) => ({ ...(await orig<typeof import('node:os')>()), homedir: () => home }));
vi.mock('../src/main/official-build', () => ({ OFFICIAL_BUILD: true }));
vi.mock('electron', () => ({ app: { getVersion: () => '0.0.0' } }));
vi.mock('node-machine-id', () => ({ machineIdSync: () => 'abcdefghijkl' }));

describe('milestone noted during a send', () => {
  it('is sent by the running flush', async () => {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    delete process.env.YOUCODED_SMOKE_TEST; delete process.env.YOUCODED_NO_ANALYTICS;
    const sent: string[] = [];
    let releaseFirst: () => void = () => {};
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
      const b = JSON.parse(init.body);
      if (b.milestone) {
        sent.push(b.milestone);
        if (b.milestone === 'first_open') await new Promise<void>((r) => { releaseFirst = r; });
      }
      return { ok: true };
    }));
    const svc = await import('../src/main/analytics-service');
    const launch = svc.runAnalyticsOnLaunch();
    await vi.waitFor(() => expect(sent).toEqual(['first_open']));
    svc.noteMilestone('setup_done'); // lands while first_open is still sending
    releaseFirst();
    await launch;
    await vi.waitFor(() => expect(sent).toEqual(['first_open', 'setup_done']));
  });
});
