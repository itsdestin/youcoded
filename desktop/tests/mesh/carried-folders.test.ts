// The app's own folders the Mesh carries between devices: helpers (specialists) always, themes only while the person's switch is on.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { serviceWorld } from './service-world';
import { tmp } from './helpers';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
const write = (root: string, f: string, text: string | Buffer): void => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); };
const has = (root: string, f: string): boolean => fs.existsSync(path.join(root, f));

async function pair() {
  W = serviceWorld(['A', 'B'], { files: true });
  const A = await W.boot('A', {}); const B = await W.boot('B', {});
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 2 && B.svc.status().rosterCount >= 2, 'both know both', 60_000);
  return { A, B, ra: tmp('carried-A-'), rb: tmp('carried-B-') };
}
const settle = async (x: Awaited<ReturnType<typeof pair>>, cond: () => boolean): Promise<void> => {
  await W.until(async () => { await x.A.svc.sharedProject(x.ra)?.pump(); await x.B.svc.sharedProject(x.rb)?.pump(); return cond(); }, 'the files arrive', 120_000, 500);
};

describe('folders the Mesh carries for the app', () => {
  it('helpers made on either device reach the other, and are on no project list', async () => {
    const x = await pair();
    write(x.ra, 'writer.md', 'w\n'); write(x.rb, 'reader.md', 'r\n');
    expect(await x.A.svc.syncSpecialists(x.ra)).toBe(true); expect(await x.B.svc.syncSpecialists(x.rb)).toBe(true);
    await settle(x, () => has(x.rb, 'writer.md') && has(x.ra, 'reader.md'));
    expect(await x.A.svc.projectChats()).toEqual([]);
  }, 200_000);
  it('themes travel without previews, sources or a theme over 50 MB, and stop when the switch goes off', async () => {
    const x = await pair();
    write(x.ra, 'small/manifest.json', '{}'); write(x.ra, '_preview/p.json', '{}'); write(x.ra, '_sources/s.json', '{}');
    write(x.ra, 'huge/manifest.json', '{}'); write(x.ra, 'huge/a.bin', ''); fs.truncateSync(path.join(x.ra, 'huge/a.bin'), 51 * 1024 * 1024);
    await x.A.svc.syncThemes(x.ra, true); await x.B.svc.syncThemes(x.rb, true);
    await settle(x, () => has(x.rb, 'small/manifest.json'));
    for (const no of ['_preview/p.json', '_sources/s.json', 'huge/manifest.json']) expect(has(x.rb, no), no).toBe(false);
    await x.A.svc.syncThemes(x.ra, false);
    expect(x.A.svc.sharedProject(x.ra)).toBeNull();
    expect(has(x.ra, 'small/manifest.json')).toBe(true);
  }, 200_000);
});
