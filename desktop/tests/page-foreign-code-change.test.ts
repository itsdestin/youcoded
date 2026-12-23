// A page that came from someone else asks again when its code changes: what was allowed was THAT code.
// Own pages keep their permissions across rebuilds (only the quiet "changed" note).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SecretsStore } from '../src/main/providers/secrets-store';
import { getSecretStorage } from '../src/main/providers/secret-storage';
import { PageConnectionsStore } from '../src/main/pages/connections-store';
import { initPagesService } from '../src/main/pages/pages-service';
import { writeRecord, type RecordOrigin } from '../src/main/pages/sharing/share-record';

let root: string; let personal: string;
let service: ReturnType<typeof initPagesService>;
const ID = 'personal:board';
const dirOf = () => path.join(personal, 'Pages', 'board');
const fetchImpl = vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));

async function writePage(origin: RecordOrigin | null) {
  const dir = dirOf();
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'page.json'), JSON.stringify({ name: 'board', connections: [
    { id: 'news', kind: 'public', address: 'example.com' }, { id: 'open', kind: 'open' }, { id: 'ask', kind: 'session' },
  ] }));
  await fs.writeFile(path.join(dir, 'page.html'), '<p>first</p>');
  if (origin) await writeRecord(dir, { v: 1, packageId: 'board-abc123', origin, source: null, contentId: 'sha256:x' });
}
const lines = async () => (await service.listAndWatch())[0].connections!;
async function rewrite() {
  await fs.writeFile(path.join(dirOf(), 'page.html'), '<p>changed by someone else</p>');
  const later = new Date(Date.now() + 5000);
  await fs.utimes(path.join(dirOf(), 'page.html'), later, later);
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'foreign-code-'));
  personal = path.join(root, 'Personal'); const userData = path.join(root, 'userData');
  fetchImpl.mockClear();
  service = initPagesService({
    personalRoot: () => personal, listProjects: async () => [], deviceId: () => 'dev-1', localFallbackDir: () => path.join(root, 'local'),
    connections: new PageConnectionsStore(userData, new SecretsStore(userData, getSecretStorage())),
    broadcast: () => {}, fetchImpl: fetchImpl as unknown as typeof fetch, lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
});
afterEach(() => { service.stop(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

describe('code change and permissions', () => {
  it('someone else\'s page: every line waits again and nothing is fetched until re-allowed', async () => {
    await writePage('link');
    expect((await service.approve(ID, {}, { remote: false })).ok).toBe(true);
    expect((await lines()).every((c) => c.approved)).toBe(true);
    await rewrite();
    expect((await lines()).map((c) => c.approved)).toEqual([false, false, false]);
    expect(await service.fetch(ID, { url: 'https://example.com/a' })).toMatchObject({ ok: false, reason: 'not-approved' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await service.approve(ID, {}, { remote: false })).ok).toBe(true);
    expect((await lines()).every((c) => c.approved)).toBe(true);
  });

  it('your own page keeps its permissions when rebuilt', async () => {
    await writePage(null);
    await service.approve(ID, {}, { remote: false });
    await rewrite();
    expect((await lines()).every((c) => c.approved)).toBe(true);
  });
});
