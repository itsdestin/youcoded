// Every registry, catalog and asset download carries a time limit, so a stalled server reaches the cached copy.
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'fs';

const home = vi.hoisted(() => {
  const fsMod = require('fs') as typeof import('fs');
  const osMod = require('os') as typeof import('os');
  const pathMod = require('path') as typeof import('path');
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'yc-limits-'));
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  process.env.YOUCODED_CATALOG_URL = 'https://catalog.test/catalog';
  return dir;
});

const { LocalSkillProvider } = await import('../src/main/skill-provider');
const { IntegrationInstaller } = await import('../src/main/integration-installer');
const { startAnnouncementService } = await import('../src/main/announcement-service');
const { fetchWithIdleLimit, STALLED_DOWNLOAD } = await import('../src/main/fetch-idle');
const { gitFromSnapshots } = await import('../src/main/git-snapshot');
const { ThemeMarketplaceProvider } = await import('../src/main/theme-marketplace-provider');

afterEach(() => { vi.unstubAllGlobals(); fs.rmSync(`${home}/.claude`, { recursive: true, force: true }); });

function stubFetch() {
  const calls: Array<{ url: string; signal?: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), signal: init?.signal });
    throw new Error('offline');
  }));
  return calls;
}

describe('download time limits', () => {
  it('limits the featured, defaults and catalog downloads', async () => {
    const calls = stubFetch();
    const provider = new LocalSkillProvider();
    await provider.getFeatured();
    await provider.getCuratedDefaults();
    await provider.listMarketplace();
    expect(calls.length).toBeGreaterThanOrEqual(4);
    for (const c of calls) expect(c.signal, c.url).toBeInstanceOf(AbortSignal);
  });

  it('limits the integrations list and the announcements file', async () => {
    const calls = stubFetch();
    await new IntegrationInstaller().listCatalog();
    startAnnouncementService();
    await vi.waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(2));
    for (const c of calls) expect(c.signal, c.url).toBeInstanceOf(AbortSignal);
  });
});

// Headers at once, then one chunk every 20 s until `chunks` are sent; after that, silence unless closed.
function trickle(chunks: number, close: boolean) {
  return vi.fn(async () => new Response(new ReadableStream({
    start(c) {
      for (let i = 1; i <= chunks; i++) setTimeout(() => { c.enqueue(new TextEncoder().encode('a')); if (close && i === chunks) c.close(); }, i * 20_000);
    },
  })));
}

describe('idle limit', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('lets a slow download that keeps moving finish', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', trickle(10, true));
    const done = fetchWithIdleLimit('https://x.test/a').then((r) => r.text());
    await vi.advanceTimersByTimeAsync(200_000);
    await expect(done).resolves.toBe('a'.repeat(10));
  });

  it('gives up on one that goes quiet, or never answers', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', trickle(2, false));
    const quiet = expect(fetchWithIdleLimit('https://x.test/a')).rejects.toThrow(STALLED_DOWNLOAD);
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
    const silent = expect(fetchWithIdleLimit('https://x.test/b')).rejects.toThrow(STALLED_DOWNLOAD);
    await vi.advanceTimersByTimeAsync(80_000);
    await Promise.all([quiet, silent]);
  });

  it("says so for a phone's plugin download and a theme install", async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
    const clone = gitFromSnapshots(['clone', 'https://github.com/a/b', `${home}/clone`]);
    const themes = new ThemeMarketplaceProvider();
    vi.spyOn(themes as any, 'fetchRegistry').mockResolvedValue({ themes: [{ slug: 't', manifestUrl: 'https://x.test/manifest.json' }] });
    const theme = themes.installTheme('t');
    await vi.advanceTimersByTimeAsync(31_000);
    await expect(clone).resolves.toEqual({ ok: false, output: STALLED_DOWNLOAD });
    await expect(theme).resolves.toEqual({ status: 'failed', error: STALLED_DOWNLOAD });
  });
});

describe('a catalog that cannot be fetched', () => {
  it('serves the saved catalog, not the old-format list', async () => {
    const saved = [{ id: 'from-catalog' }];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ entries: saved }))));
    const provider = new LocalSkillProvider();
    await (provider as any).fetchIndex();
    vi.useFakeTimers({ now: Date.now() + 48 * 3600_000, toFake: ['Date'] });
    const calls = stubFetch();
    await expect((provider as any).fetchIndex()).resolves.toEqual(saved);
    expect(calls.map((c) => c.url)).toEqual(['https://catalog.test/catalog']);
    vi.useRealTimers();
  });
});

describe('integrations list', () => {
  it('is fetched again after a restart', async () => {
    const serve = (version: string) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ version, integrations: [] }))));
    serve('1');
    await new IntegrationInstaller().listCatalog();
    serve('2');
    await expect(new IntegrationInstaller().listCatalog()).resolves.toMatchObject({ version: '2' });
  });

  it('is still listed offline from an old cached copy after a restart', async () => {
    const online = { version: '1', integrations: [{ slug: 'x', status: 'available' }] };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(online))));
    await new IntegrationInstaller().listCatalog();
    vi.useFakeTimers({ now: Date.now() + 48 * 3600_000, toFake: ['Date'] });
    stubFetch();
    await expect(new IntegrationInstaller().listCatalog()).resolves.toEqual(online);
    vi.useRealTimers();
  });
});
