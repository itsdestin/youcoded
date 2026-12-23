// Pressing Install with no internet showed git's own output, cut off mid-word. Offline is said plainly; any other
// failure keeps its own words.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-offline-'));
const oldHome = process.env.HOME;
process.env.HOME = home;
afterAll(() => { process.env.HOME = oldHome; fs.rmSync(home, { recursive: true, force: true }); });

const { offlineOr, useFetchForNetworkCheck } = await import('../src/main/network-check');
const { NO_INTERNET_MESSAGE } = await import('../src/shared/no-internet');
const { installPlugin } = await import('../src/main/plugin-installer');

describe('a download that fails', () => {
  it('says the computer is offline when it is', async () => {
    useFetchForNetworkCheck(() => Promise.reject(new Error('offline')));
    // Port 1 on this computer: git fails to connect without touching the internet.
    const result = await installPlugin({ id: 'theme-builder', sourceType: 'url', sourceRef: 'https://127.0.0.1:1/x.git', sourceMarketplace: 'youcoded' });
    expect(result).toEqual({ status: 'failed', error: NO_INTERNET_MESSAGE });
  });

  it('keeps its own words while online', async () => {
    useFetchForNetworkCheck(() => Promise.resolve({}));
    const result = await installPlugin({ id: 'theme-builder', sourceType: 'url', sourceRef: 'https://127.0.0.1:1/x.git', sourceMarketplace: 'youcoded' });
    expect(result.status).toBe('failed');
    expect((result as { error: string }).error).toContain('git clone failed');
  });

  it('asks about the connection only for download failures', async () => {
    let asked = 0;
    const online = async () => { asked++; return false; };
    expect(await offlineOr('Invalid plugin id', online)).toBe('Invalid plugin id');
    expect(asked).toBe(0);
    expect(await offlineOr('fetch failed', online)).toBe(NO_INTERNET_MESSAGE);
  });
});
