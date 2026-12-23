// docs/privacy.html promises that the iPhone app sends no usage counts. One line in analytics-service.ts keeps that
// promise, so it is tested here: the same start-up that counts a computer must send nothing on an iPhone.
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const home = vi.hoisted(() => require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'an-ios-')));
vi.mock('node:os', async (orig) => ({ ...(await orig<typeof import('node:os')>()), homedir: () => home }));
vi.mock('../src/main/official-build', () => ({ OFFICIAL_BUILD: true }));
vi.mock('electron', () => ({ app: { getVersion: () => '0.0.0' } }));
vi.mock('node-machine-id', () => ({ machineIdSync: () => 'abcdefghijkl' }));

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.resetModules(); });

async function runOn(host: string): Promise<number> {
  for (const k of ['YOUCODED_SMOKE_TEST', 'YOUCODED_NO_ANALYTICS', 'GITHUB_ACTIONS']) vi.stubEnv(k, undefined);
  vi.stubEnv('YOUCODED_HOST_OS', host);
  const send = vi.fn(async () => ({ ok: true }));
  vi.stubGlobal('fetch', send);
  fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  vi.resetModules();
  const { runAnalyticsOnLaunch } = await import('../src/main/analytics-service');
  await runAnalyticsOnLaunch();
  return send.mock.calls.length;
}

describe('usage counts', () => {
  it('are sent from a phone running Android (so the check below can fail)', async () => { expect(await runOn('android')).toBeGreaterThan(0); });
  it('are never sent from an iPhone', async () => { expect(await runOn('ios')).toBe(0); });
});
