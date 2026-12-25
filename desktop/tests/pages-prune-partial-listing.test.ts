// A page that drops out of one listing (half-written page.json) must keep its
// approvals and saved key; only a complete listing may prune.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { promises as fs, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SecretsStore } from '../src/main/providers/secrets-store';
import { getSecretStorage } from '../src/main/providers/secret-storage';
import { PageConnectionsStore } from '../src/main/pages/connections-store';
import { initPagesService } from '../src/main/pages/pages-service';

const WEATHER = { id: 'weather', kind: 'key', service: 'OpenWeather', address: 'api.openweathermap.org', access: 'lookup', keyIn: 'query', keyParam: 'appid' };
let root: string; let personal: string; let service: ReturnType<typeof initPagesService>;

async function writePage(slug: string, connections: unknown[]) {
  const dir = path.join(personal, 'Pages', slug);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'page.json'), JSON.stringify({ name: slug, description: 'd', icon: 'page', connections }));
  await fs.writeFile(path.join(dir, 'page.html'), '<!doctype html><html><body>hi</body></html>');
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'pages-prune-'));
  personal = path.join(root, 'Personal');
  const userData = path.join(root, 'userData');
  service = initPagesService({
    personalRoot: () => personal, listProjects: async () => [], deviceId: () => 'dev-1',
    localFallbackDir: () => path.join(root, 'local'),
    connections: new PageConnectionsStore(userData, new SecretsStore(userData, getSecretStorage())),
    broadcast: () => {}, fetchImpl: vi.fn() as unknown as typeof fetch,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
});
afterEach(() => { service.stop(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

describe('pruning against a partial listing', () => {
  it('keeps a page\'s approval and saved key when its page.json is briefly unreadable', async () => {
    await writePage('weather', [WEATHER]);
    await writePage('notes', []);
    await service.approve('personal:weather', { weather: 'sk-secret' }, { remote: false });
    const good = path.join(personal, 'Pages', 'weather', 'page.json');
    const text = await fs.readFile(good, 'utf8');
    await fs.writeFile(good, text.slice(0, 20)); // half written
    await service.savedKeys(); // Settings opens while the page is missing from the listing
    await fs.writeFile(good, text);
    const page = (await service.listAndWatch()).find((p) => p.id === 'personal:weather')!;
    expect(page.connections).toMatchObject([{ approved: true, savedKey: true }]);
    expect((await service.savedKeys()).length).toBe(1);
  });
});
