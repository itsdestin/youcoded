// What happens to the PERSON browsing from the panel (downloads, idle tabs, their pages), over fake pages; the
// real browser is assistant-browser-live.test.ts.
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { chromium } from 'playwright-core';
import { BrowserService, type BrowserServiceOptions } from '../src/main/assistant-browser/browser-service';

const roots: string[] = [];
const services: BrowserService[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const s of services.splice(0)) await s.dispose();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true, maxRetries: 5 });
});

function fakePage(url = 'https://shop.example/') {
  const handlers: Record<string, (arg?: any) => void> = {};
  const page = {
    handlers,
    closed: false,
    on: (event: string, fn: (arg?: any) => void) => { handlers[event] = fn; },
    url: () => url,
    title: async () => 'Shop',
    isClosed: () => page.closed,
    close: async () => { page.closed = true; handlers.close?.(); },
    goto: vi.fn(async () => null),
    reload: vi.fn(async () => null),
    setViewportSize: async () => {},
    mainFrame: () => ({}),
    evaluate: async () => 'complete',
    mouse: { move: async () => {}, click: async () => {} },
    keyboard: { press: async () => {}, insertText: async () => {} },
  };
  return page;
}

function setup(over: Partial<BrowserServiceOptions> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-browser-person-'));
  roots.push(root);
  const downloads = path.join(root, 'Downloads');
  const service = new BrowserService({ rootDir: path.join(root, 'app'), downloadsDir: downloads, chromium, getLaunchConfig: async () => { throw new Error('unused'); }, ...over });
  services.push(service);
  const page = fakePage();
  (service as any).adopt('s', page);
  return { service, page, root, downloads };
}

const download = (name: string, fail = false) => ({
  suggestedFilename: () => name,
  saveAs: async (to: string) => { if (fail) throw new Error('net::ERR_FAILED'); fs.writeFileSync(to, 'data'); },
});

describe('a download the person clicked in the Browser panel', () => {
  it('lands in the computer\'s Downloads folder and shows in the panel', async () => {
    const { service, page, downloads } = setup();
    await service.personOpen('s', 'https://shop.example/');
    page.handlers.download(download('report.pdf'));
    await vi.waitFor(() => expect(service.state('s').download).toMatchObject({ name: 'report.pdf', status: 'done', path: path.join(downloads, 'report.pdf') }));
    expect(fs.existsSync(path.join(downloads, 'report.pdf'))).toBe(true);
    // Never swept with the app's own files.
    await service.pruneOld(-1);
    expect(fs.existsSync(path.join(downloads, 'report.pdf'))).toBe(true);
  });

  it('says when it failed', async () => {
    const { service, page } = setup();
    await service.personOpen('s', 'https://shop.example/');
    page.handlers.download(download('report.pdf', true));
    await vi.waitFor(() => expect(service.state('s').download).toMatchObject({ name: 'report.pdf', status: 'failed' }));
  });

  it('the assistant\'s downloads stay in the app\'s own folder, during a call and after it', async () => {
    const { service, page, root, downloads } = setup();
    await service.personOpen('s', 'https://shop.example/');
    await service.withSession('s', async () => {});
    page.handlers.download(download('quiet.pdf'));
    await vi.waitFor(() => expect(fs.existsSync(path.join(root, 'app', 'downloads', 's', 'quiet.pdf'))).toBe(true));
    expect(fs.existsSync(path.join(downloads, 'quiet.pdf'))).toBe(false);
    expect(service.state('s').download ?? null).toBeNull();
  });
});
