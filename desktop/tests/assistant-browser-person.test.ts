// What happens to the PERSON browsing from the panel (downloads, idle tabs, their pages), over fake pages; the
// real browser is assistant-web-browser-live.test.ts.
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { chromium } from 'playwright-core';
import { BrowserService, type BrowserServiceOptions } from '../src/main/assistant-browser/browser-service';
import { createBrowserHost } from '../src/main/assistant-browser/browser-host';
import { BrowserPolicy, openForPerson, type RunnerEnv } from '../src/main/assistant-browser/browser-tool-runners';
import type { MainToWorker, WorkerToMain } from '../src/main/assistant-browser/browser-protocol';
import { BrowserInstaller } from '../src/main/assistant-browser/browser-installer';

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

describe('tabs the person is using are not closed as idle', () => {
  async function idle() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const made = setup({ sessionIdleMs: 1000 });
    // An assistant call starts the idle clock.
    await made.service.withSession('s', async () => {});
    return made;
  }

  it('closes them after the quiet time', async () => {
    const { page } = await idle();
    await vi.advanceTimersByTimeAsync(1100);
    expect(page.closed).toBe(true);
  });

  it.each([
    ['clicking', (s: BrowserService) => s.personInput('s', { type: 'mouse', action: 'down', x: 1, y: 1, clickCount: 1 })],
    ['reloading', (s: BrowserService) => s.personNav('s', 'reload')],
    ['typing an address', (s: BrowserService) => s.personOpen('s', 'https://shop.example/a')],
  ])('%s starts the quiet time again', async (_what, act) => {
    const { service, page } = await idle();
    await vi.advanceTimersByTimeAsync(700);
    await act(service);
    await vi.advanceTimersByTimeAsync(700);
    expect(page.closed).toBe(false);
  });

  it('while the panel is showing them', async () => {
    const { service, page } = await idle();
    service.watch('s');
    await vi.advanceTimersByTimeAsync(3000);
    expect(page.closed).toBe(false);
    service.unwatch('s');
    await vi.advanceTimersByTimeAsync(1100);
    expect(page.closed).toBe(true);
  });
});

describe('a computer with no browser', () => {
  it('says so in the panel\'s state, and finds one installed since', async () => {
    const { service } = setup({ getLaunchConfig: async () => ({ showWindow: false, myChrome: false, browser: null }) });
    await expect(service.personOpen('none', 'https://shop.example/')).rejects.toThrow('No browser');
    expect(service.state('none')).toMatchObject({ run: 'error', errorCode: 'no-browser' });

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-browser-host-none-'));
    roots.push(root);
    const sent: WorkerToMain[] = [];
    let receive!: (e: { data: MainToWorker }) => void;
    const found: any[] = [];
    createBrowserHost({ postMessage: (m: WorkerToMain) => sent.push(m), on: (_e: string, fn: any) => { receive = fn; } } as any, root, { discover: async () => [...found], cliPath: '' });
    const info = async (id: number) => {
      receive({ data: { t: 'cmd', id, command: { cmd: 'info' } } });
      return vi.waitFor(() => {
        const reply = sent.find((m) => m.t === 'reply' && m.id === id);
        expect(reply).toBeDefined();
        return (reply as any).value;
      });
    };
    expect((await info(1)).browsers).toEqual([]);
    found.push({ kind: 'chrome', label: 'Google Chrome', executablePath: '/usr/bin/google-chrome' });
    expect((await info(2)).browsers).toHaveLength(1);
  });
});

describe('a website asking "are you sure?"', () => {
  function question(type = 'confirm') {
    return { type: () => type, message: () => 'Delete the draft?', accept: vi.fn(async () => {}), dismiss: vi.fn(async () => {}) };
  }
  async function clicked(over: Partial<BrowserServiceOptions> = {}) {
    const made = setup(over);
    made.service.watch('s');
    await made.service.personInput('s', { type: 'mouse', action: 'down', x: 1, y: 1, clickCount: 1 });
    return made;
  }

  it('after the person\'s click it is shown in the panel and answered as they choose', async () => {
    const { service, page } = await clicked();
    const d = question();
    page.handlers.dialog(d);
    expect(d.accept).not.toHaveBeenCalled();
    expect(d.dismiss).not.toHaveBeenCalled();
    const shown = service.state('s').dialog!;
    expect(shown.message).toBe('Delete the draft?');
    service.answerDialog('s', shown.id, true);
    expect(d.accept).toHaveBeenCalled();
    expect(service.state('s').dialog).toBeNull();
  });

  it('is answered Cancel when nobody answers in time', async () => {
    const { service, page } = await clicked({ dialogMs: 20 });
    const d = question();
    page.handlers.dialog(d);
    await vi.waitFor(() => expect(d.dismiss).toHaveBeenCalled());
    expect(service.state('s').dialog).toBeNull();
  });

  it('is answered Cancel when the assistant starts to act', async () => {
    const { service, page } = await clicked();
    const d = question();
    page.handlers.dialog(d);
    await service.withSession('s', async () => {});
    expect(d.dismiss).toHaveBeenCalled();
    expect(service.state('s').dialog).toBeNull();
  });

  it('leaving a page with unsaved changes asks the person, and still never holds up the assistant', async () => {
    const { service, page } = await clicked();
    const d = { ...question('beforeunload'), message: () => '' };
    page.handlers.dialog(d);
    expect(d.accept).not.toHaveBeenCalled();
    const shown = service.state('s').dialog!;
    expect(shown).toMatchObject({ kind: 'beforeunload', message: 'Changes may be lost.' });
    service.answerDialog('s', shown.id, false);
    expect(d.dismiss).toHaveBeenCalled();
    const mine = { ...question('beforeunload'), message: () => '' };
    await service.withSession('s', async () => { page.handlers.dialog(mine); });
    expect(mine.accept).toHaveBeenCalled();
  });

  it('during the assistant\'s own step it is answered at once, as before', async () => {
    const { service, page } = await clicked();
    const d = question();
    await service.withSession('s', async () => { page.handlers.dialog(d); });
    expect(d.dismiss).toHaveBeenCalled();
    expect(service.state('s').dialog).toBeNull();
  });

  it.each([
    ['alert', undefined, undefined],
    ['prompt', 'Ada', 'Ada'],
  ])('a %s after the person\'s click reaches them too', async (type, typed, sent) => {
    const { service, page } = await clicked();
    const d = { ...question(type), defaultValue: () => 'suggested' };
    page.handlers.dialog(d);
    expect(d.accept).not.toHaveBeenCalled();
    expect(d.dismiss).not.toHaveBeenCalled();
    const shown = service.state('s').dialog!;
    expect(shown).toMatchObject({ kind: type, message: 'Delete the draft?', ...(type === 'prompt' ? { value: 'suggested' } : {}) });
    service.answerDialog('s', shown.id, true, typed);
    expect(d.accept).toHaveBeenCalledWith(sent);
  });

  // Seen on a real Chrome window: it draws its own box while we hold the question, and answering there works.
  it.each(['confirm', 'alert', 'prompt'])('in a shown window a %s is left for the person to answer there', async (type) => {
    const { service, page } = setup();
    (service as any).windowShown = true;
    const d = question(type);
    page.handlers.dialog(d);
    expect(d.accept).not.toHaveBeenCalled();
    expect(d.dismiss).not.toHaveBeenCalled();
    expect(service.state('s').dialog).toBeNull();
  });
});

describe('an address the person typed that did not load', () => {
  async function open(error: string) {
    const made = setup();
    made.page.goto.mockRejectedValue(new Error(`page.goto: ${error}\nCall log:\n  - navigating`));
    const env = { service: made.service, policy: new BrowserPolicy() } as unknown as RunnerEnv;
    const result = await openForPerson(env, 's', 'https://shop.example/x');
    return { ...made, result, loading: made.service.state('s').tabs[0].loading };
  }

  it.each([
    ['net::ERR_NAME_NOT_RESOLVED at https://shop.example/x', 'That address wasn\'t found. Check the spelling.'],
    ['net::ERR_INTERNET_DISCONNECTED', 'This computer isn\'t connected to the internet.'],
    ['net::ERR_CONNECTION_REFUSED', 'The site refused the connection.'],
    ['net::ERR_CERT_AUTHORITY_INVALID', 'The site\'s security certificate can\'t be trusted, so it wasn\'t opened.'],
    ['net::ERR_SSL_PROTOCOL_ERROR', 'A secure connection to the site couldn\'t be made.'],
    ['net::ERR_CONNECTION_TIMED_OUT', 'The site took too long to answer. Try again.'],
    ['net::ERR_CONNECTION_RESET', 'The connection to the site was cut off. Try again.'],
    ['net::ERR_EMPTY_RESPONSE', 'The connection to the site was cut off. Try again.'],
    ['net::ERR_TOO_MANY_REDIRECTS', 'The site kept redirecting in a loop, so it never loaded.'],
    ['net::ERR_INVALID_AUTH_CREDENTIALS', 'This page asks for a username and password, which this panel can\'t take. Open it in your own web browser.'],
    ['net::ERR_SOMETHING_NEW', 'That page couldn\'t be opened.'],
  ])('%s is said in plain words and the tab stops spinning', async (error, words) => {
    const { result, loading } = await open(error);
    expect(result).toEqual({ ok: false, error: words });
    expect(loading).toBe(false);
  });

  it.each([
    'net::ERR_ABORTED at https://shop.example/x',
    'Navigation to "https://shop.example/x" is interrupted by another navigation to "https://shop.example/y"',
  ])('stopping it or typing another is not an error: %s', async (error) => {
    expect((await open(error)).result).toEqual({ ok: true });
  });

  it('a link straight to a file is not an error, and the empty tab stops spinning', async () => {
    const { result, loading } = await open('Download is starting');
    expect(result).toEqual({ ok: true });
    expect(loading).toBe(false);
  });

  it('a slow page is still loading, not an error', async () => {
    const { result, loading } = await open('Timeout 20000ms exceeded.');
    expect(result).toEqual({ ok: true });
    expect(loading).toBe(true);
  });
});

describe('a page that crashes', () => {
  function withBrowser() {
    const made = setup();
    const opened: ReturnType<typeof fakePage>[] = [];
    (made.service as any).context = { newPage: async () => { const p = fakePage('about:blank'); opened.push(p); return p; }, close: async () => {} };
    return { ...made, opened };
  }

  it('is reopened once at its address, then says it crashed', async () => {
    const { service, page, opened } = withBrowser();
    page.handlers.crash();
    await vi.waitFor(() => expect(page.closed).toBe(true));
    expect(opened[0].goto).toHaveBeenCalledWith('https://shop.example/', expect.anything());
    expect(service.state('s').tabs).toHaveLength(1);
    expect(service.state('s').tabs[0].crashed).toBeFalsy();

    opened[0].url = () => 'https://shop.example/';
    opened[0].handlers.crash();
    expect(service.state('s').tabs[0].crashed).toBe(true);
    expect(opened).toHaveLength(1);
    // Try again (reload) opens a fresh tab in its place.
    await service.personNav('s', 'reload');
    expect(opened).toHaveLength(2);
    expect(opened[1].goto).toHaveBeenCalledWith('https://shop.example/', expect.anything());
    expect(service.state('s').tabs.map((t) => t.crashed ?? false)).toEqual([false]);
  });

  it('keeps its place and does not take over from the tab being used', async () => {
    const { service, page, opened } = withBrowser();
    const second = fakePage('https://other.example/');
    (service as any).adopt('s', second);
    page.handlers.crash();
    await vi.waitFor(() => expect(page.closed).toBe(true));
    expect((service as any).sessions.get('s').pages).toEqual([opened[0], second]);
    expect((service as any).sessions.get('s').active).toBe(second);
  });
});

describe('the panel\'s live picture', () => {
  // The window's id is asked for first; a panel that shrinks meanwhile must not be grown back.
  it('drops a window resize that was asked for a page size the panel no longer has', async () => {
    const sent: string[] = [];
    let onFrame: (f: unknown) => void = () => {};
    let size = { width: 1800, height: 900 };
    let answer: () => void = () => {};
    const cdp = {
      on: (ev: string, cb: (f: unknown) => void) => { if (ev === 'Page.screencastFrame') onFrame = cb; },
      send: async (method: string) => {
        sent.push(method);
        if (method === 'Browser.getWindowForTarget') await new Promise<void>((r) => { answer = r; });
        return { windowId: 7 };
      },
      detach: async () => {},
    };
    const page = { isClosed: () => false, viewportSize: () => size };
    const service = new BrowserService({ rootDir: os.tmpdir(), chromium: {} as never, getLaunchConfig: async () => ({ showWindow: false, myChrome: false, browser: null }) });
    const svc = service as any;
    svc.context = { newCDPSession: async () => cdp };
    svc.entry('s').active = page;
    service.watch('s');
    const tick = () => new Promise((r) => setImmediate(r));
    await tick();
    onFrame({ data: 'x', sessionId: 1, metadata: { deviceWidth: 1800, deviceHeight: 813 } });
    size = { width: 600, height: 500 };
    answer();
    await tick();
    expect(sent).not.toContain('Browser.setContentsSize');
  });

  it('starts by itself after a refusal while the page was changing', async () => {
    const { service, page } = setup();
    let fail = true;
    const sessions: unknown[] = [];
    (service as any).context = { close: async () => {}, newCDPSession: async () => {
      const cdp = { on: vi.fn(), detach: vi.fn(async () => {}), send: vi.fn(async (m: string) => { if (fail && m === 'Page.startScreencast') throw new Error('no picture'); }) };
      sessions.push(cdp);
      return cdp;
    } };
    service.watch('s');
    await vi.waitFor(() => expect((sessions[0] as any).detach).toHaveBeenCalled());
    fail = false;
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    expect((sessions[1] as any).detach).not.toHaveBeenCalled();
    expect(page.closed).toBe(false);
  });
});

describe('the page takes the panel\'s size', () => {
  it('starts the picture again when none of the new size comes', async () => {
    const { service, page } = setup();
    const starts = vi.fn();
    let frame: (f: unknown) => void = () => {};
    (service as any).context = { close: async () => {}, newCDPSession: async () => ({
      on: (_e: string, f: typeof frame) => { frame = f; }, detach: async () => {},
      send: async (m: string) => { if (m === 'Page.startScreencast') starts(); return {}; },
    }) };
    (page as any).setViewportSize = async () => {};
    service.watch('s');
    await vi.waitFor(() => expect(starts).toHaveBeenCalledTimes(1));
    frame({ data: '', sessionId: 1, metadata: { deviceWidth: 1280, deviceHeight: 800 } });
    service.setViewSize('s', 390, 700, true);
    await vi.waitFor(() => expect(starts).toHaveBeenCalledTimes(2));
    frame({ data: '', sessionId: 1, metadata: { deviceWidth: 390, deviceHeight: 700 } });
    expect((service as any).watchers.get('s').isOf({ width: 390, height: 700 })).toBe(true);
  });
  it('asks again when refused while the page was changing', async () => {
    const { service, page } = setup();
    const asked = vi.fn().mockRejectedValueOnce(new Error('Not attached to an active page')).mockResolvedValue(undefined);
    (page as any).setViewportSize = asked;
    service.setViewSize('s', 390, 700, true);
    await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(2));
    expect(asked).toHaveBeenLastCalledWith({ width: 390, height: 700 });
  });
});

describe('a browser download started while the assistant waits on "no browser"', () => {
  it('answers the waiting offer, so the card goes and the assistant hears it', async () => {
    const { service } = setup();
    const answer = service.ask('s', { kind: 'no-browser', message: 'Download one?' }, { timeoutMs: 60_000 });
    service.answerDownloadOffers();
    expect(await answer).toBe('download');
    expect(service.state('s').prompt).toBeNull();
  });

  it('the panel\'s and Settings\' Download button does that', async () => {
    const start = vi.spyOn(BrowserInstaller.prototype, 'start').mockImplementation(() => {});
    const answered = vi.spyOn(BrowserService.prototype, 'answerDownloadOffers');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-browser-host-'));
    roots.push(root);
    let receive: (e: { data: MainToWorker }) => void = () => {};
    createBrowserHost({ postMessage: () => {}, on: (_e: string, fn: any) => { receive = fn; } } as any, root, { discover: async () => [], cliPath: '' });
    receive({ data: { t: 'cmd', id: 1, command: { cmd: 'download' } } });
    await vi.waitFor(() => expect(answered).toHaveBeenCalled());
    expect(start).toHaveBeenCalled();
    start.mockRestore(); answered.mockRestore();
  });
});

describe('the browser itself crashing', () => {
  function running() {
    const made = setup();
    const contexts: Array<{ newPage: () => Promise<any> }> = [];
    const launch = () => {
      const ctx = { newPage: async () => fakePage('about:blank'), close: async () => {} };
      contexts.push(ctx);
      return ctx;
    };
    const svc = made.service as any;
    svc.context = launch();
    svc.run = 'running';
    svc.ensureContext = async () => {
      if (!svc.context) { svc.context = launch(); svc.run = 'running'; }
      return svc.context;
    };
    return { ...made, svc, contexts };
  }

  it('opens the pages again once, then says so and keeps them for Try again', async () => {
    const { service, svc, contexts } = running();
    svc.onContextClosed(svc.context);
    await vi.waitFor(() => expect(service.pages('s')).toHaveLength(1));
    expect(contexts).toHaveLength(2);
    expect((service.pages('s')[0] as any).goto).toHaveBeenCalledWith('https://shop.example/', expect.anything());
    expect(service.takeNotes('s').join(' ')).toContain('started again');
    // Again straight away: no loop.
    (service.pages('s')[0] as any).url = () => 'https://shop.example/';
    svc.onContextClosed(svc.context);
    expect(contexts).toHaveLength(2);
    expect(service.state('s')).toMatchObject({ run: 'error', error: 'The browser stopped unexpectedly.' });
    expect(service.state('s').tabs.map((t) => t.url)).toEqual(['https://shop.example/']);
  });

  it('keeps the lost tabs for Try again after another chat starts the browser', async () => {
    const { service, svc } = running();
    svc.onContextClosed(svc.context);
    await vi.waitFor(() => expect(service.pages('s')).toHaveLength(1));
    (service.pages('s')[0] as any).url = () => 'https://shop.example/';
    svc.onContextClosed(svc.context);
    await service.personTab('other', 'new');
    svc.run = 'running';
    expect(service.state('s')).toMatchObject({ run: 'error', error: 'The browser stopped unexpectedly.' });
    expect(service.state('s').tabs.map((t) => t.url)).toEqual(['https://shop.example/']);
    expect(service.state('other').run).toBe('running');
    await service.personTab('s', 'new');
    expect(service.state('s').run).toBe('running');
  });

  it('brings back only what was open, not what an earlier stop remembered', async () => {
    const { service, svc } = running();
    (service as any).entry('old').lastUrls = ['https://old.example/'];
    svc.onContextClosed(svc.context);
    await vi.waitFor(() => expect(service.pages('s')).toHaveLength(1));
    expect(service.pages('old')).toHaveLength(0);
    expect(service.lastUrls('old')).toEqual(['https://old.example/']);
  });

  it('does not start again when stopped while pages are reopening', async () => {
    const { service, svc, contexts } = running();
    (service as any).adopt('s', fakePage('https://two.example/'));
    svc.ensureContext = async () => {
      if (!svc.context) {
        const ctx = { newPage: async () => { const p = fakePage('about:blank'); p.goto.mockImplementation(async () => { await service.stop(); return null; }); return p; }, close: async () => {} };
        contexts.push(ctx);
        svc.context = ctx; svc.run = 'running';
      }
      return svc.context;
    };
    svc.onContextClosed(svc.context);
    await vi.waitFor(() => expect(svc.run).toBe('stopped'));
    // A settle: nothing more should start.
    await new Promise((r) => setTimeout(r, 20));
    expect(contexts).toHaveLength(2);
  });

  it('is not reopened after a stop on purpose', async () => {
    const { service, svc, contexts } = running();
    await service.stop();
    expect(contexts).toHaveLength(1);
    expect(svc.run).toBe('stopped');
  });
});

describe('a typed address that goes nowhere', () => {
  it('ends the spinner', async () => {
    const { service, page } = setup();
    page.goto.mockRejectedValueOnce(new Error('page.goto: net::ERR_ABORTED'));
    await expect(service.personOpen('s', 'https://shop.example/a')).rejects.toThrow('ERR_ABORTED');
    expect(service.state('s').tabs[0].loading).toBe(false);
  });
});

describe('Cancel on a download that had just finished', () => {
  it('still says where the file is', async () => {
    const { service, page, downloads } = setup();
    await service.personOpen('s', 'https://shop.example/');
    let finish!: () => void;
    page.handlers.download({ suggestedFilename: () => 'a.pdf', cancel: async () => {}, saveAs: (to: string) => new Promise<void>((r) => { finish = () => { fs.writeFileSync(to, 'x'); r(); }; }) });
    await vi.waitFor(() => expect(finish).toBeTruthy());
    await service.cancelDownload('s', service.state('s').download!.id);
    finish();
    await vi.waitFor(() => expect(service.state('s').download).toMatchObject({ status: 'done', path: path.join(downloads, 'a.pdf') }));
  });
});

describe('the browser resting while a download arrives', () => {
  it('stays up until the download has finished', async () => {
    const { service, page } = setup({ browserIdleMs: 20 });
    const svc = service as any;
    svc.context = { close: vi.fn(async () => {}) };
    svc.run = 'running';
    let finish!: () => void;
    page.handlers.download({ suggestedFilename: () => 'big.iso', saveAs: (to: string) => new Promise<void>((r) => { finish = () => { fs.writeFileSync(to, 'x'); r(); }; }) });
    // The tab that started it is gone.
    svc.sessions.get('s').pages = [];
    const stop = vi.spyOn(service, 'stop').mockResolvedValue(undefined);
    svc.armBrowserIdle();
    await new Promise((r) => setTimeout(r, 80));
    expect(stop).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(stop).toHaveBeenCalled());
  });
});

describe('cancelling a download from the panel', () => {
  it('stops it and takes the line away without calling it a failure', async () => {
    const { service, page } = setup();
    let fail!: (e: Error) => void;
    const cancel = vi.fn(async () => { fail(new Error('canceled')); });
    await service.personOpen('s', 'https://shop.example/');
    page.handlers.download({ suggestedFilename: () => 'slow.zip', saveAs: () => new Promise<void>((_r, j) => { fail = j; }), cancel });
    await vi.waitFor(() => expect(fail).toBeTruthy());
    const { id } = service.state('s').download!;
    await service.cancelDownload('s', id);
    expect(cancel).toHaveBeenCalled();
    const notes: string[] = [];
    await vi.waitFor(() => { notes.push(...service.takeNotes('s')); expect(notes).toContain('The person cancelled a download.'); });
    expect(notes.join(' ')).not.toContain('didn\'t finish');
    expect(service.state('s').download).toBeNull();
  });
});
