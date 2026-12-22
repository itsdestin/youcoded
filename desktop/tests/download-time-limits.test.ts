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

describe('integrations list', () => {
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
