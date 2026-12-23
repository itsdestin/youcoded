// @vitest-environment jsdom
// The document a page is framed in, and the small script the page receives. Our shell always wins: the policy,
// the theme and the bootstrap cannot be moved, commented out or faked by anything the page's author writes, and
// the bootstrap believes only the host. The bootstrap is run the way the frame runs it (a fake host window), so
// what is tested is the code the page actually receives. Wording is never pinned: where two outcomes must be told
// apart, the reasons are compared with each other.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prepareHostedDocument, paneIsGlass, readThemeCss, watchThemeCss, PAGE_SEE_THROUGH_ATTR, PAGE_COPY_KEY } from '../src/renderer/components/pages/page-theme';
import { PAGES_SOLID_ATTR } from '../src/renderer/themes/look-overrides';
import { PAGE_CHATS_REFUSED, PAGE_PROGRAM_REFUSED, PAGE_SESSION_REFUSED } from '../src/shared/pages-types';

const THEME = ':root { --canvas: #fff; }';
const KIT = 'body { margin: 0; }';
type Conn = { kind: string; id?: string; approved?: boolean; access?: string; file?: string };
const doc = (html: string, connections: Conn[] = []) => prepareHostedDocument(html, THEME, KIT, null, connections);
const cspOf = (out: string) => /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(out)?.[1] ?? '';
const headOf = (out: string) => out.slice(out.indexOf('<head>') + 6, out.indexOf('</head>'));
const bodyOf = (out: string) => out.slice(out.indexOf('</head>') + 7);

describe('the framed page document is our own shell', () => {
  it('puts the policy first, then the theme, the kit and the bootstrap, and the author\'s own head after ours', () => {
    const out = doc('<html><head><title>T</title></head><body><p>hi</p></body></html>');
    expect(out.startsWith('<!doctype html><html><head><meta http-equiv="Content-Security-Policy"')).toBe(true);
    const head = headOf(out);
    const order = ['Content-Security-Policy', 'x-dns-prefetch-control', 'youcoded-theme', 'youcoded-kit', '<script>', '<title>T</title>'].map((s) => head.indexOf(s));
    expect(order.every((n) => n >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(head).toContain('x-dns-prefetch-control" content="off"'); // link prefetching reaches an attacker's nameserver
    expect(bodyOf(out)).toContain('<p>hi</p>');
  });

  it('is not fooled by a commented-out head, a head inside a textarea or a script, a missing head or a fragment', () => {
    const commented = doc('<!-- <head> -->\n<style>p{color:red}</style>\n<p>hi</p>');
    expect(commented.indexOf('Content-Security-Policy')).toBeLessThan(commented.indexOf('<!--')); // nothing of ours is inside the comment
    expect(commented.indexOf('<!--')).toBeGreaterThan(commented.indexOf('</head>'));
    expect(commented.indexOf('p{color:red}')).toBeGreaterThan(commented.indexOf('youcoded-kit')); // a tie still goes to the author

    const area = doc('<html><head><style>h1{color:blue}</style></head><body><textarea><head>typed</head></textarea></body></html>');
    expect(headOf(area)).toContain('h1{color:blue}');
    expect(headOf(area)).not.toContain('typed');
    expect(bodyOf(area)).toContain('<textarea><head>typed</head></textarea>');

    const script = doc('<script src="/a.js"></script><script>var a = "<head>";</script><html><head><meta name="x" content="y"></head><body><p>p</p></body></html>');
    expect(headOf(script)).toContain('<meta name="x" content="y">');
    expect(headOf(script)).not.toContain('var a');
    for (const s of ['<script src="/a.js"></script>', 'var a = "<head>";', '<p>p</p>']) expect(bodyOf(script)).toContain(s);

    const bare = doc('<div id="app">x</div>');
    expect(cspOf(bare)).toContain("default-src 'none'");
    expect(bodyOf(bare)).toContain('<div id="app">x</div>');
    expect(headOf(bare)).not.toContain('<div');
    const noBody = doc('<!DOCTYPE html>\n<html lang="en"><head><style>a{}</style></head>\n<p>loose</p></html>');
    expect(headOf(noBody)).toContain('a{}');
    expect(bodyOf(noBody)).toContain('<p>loose</p>');
    expect([noBody.match(/<\/html>/g)?.length, noBody.match(/<html/g)?.length]).toEqual([1, 1]); // the author's wrapper tags are gone
  });

  it('keeps the attributes the author put on html and body, but not those of a tag never closed', () => {
    const out = doc('<html lang="en" class="dark"><head></head><body data-x="1" class="p"><p>hi</p></body></html>');
    expect(out).toContain('<html lang="en" class="dark"><head>');
    expect(out).toContain('<body data-x="1" class="p">');
    expect(doc('<body class="x')).toContain('<body>');
  });

  it('carries the page data escaped so it cannot end the script', () => {
    const out = prepareHostedDocument('<p>hi</p>', THEME, KIT, { note: '</script><img>' });
    expect(out).toContain('<\\/script>');
    // Two real ends: the bootstrap's and the kit dropdown's; the data adds none.
    expect(out.match(/<\/script>/g) ?? []).toHaveLength(2);
  });
});

describe('the policy the document carries', () => {
  it.each([
    ['no connections', [], ["connect-src 'none'", 'img-src data: blob:', 'font-src data:'], ['https:', 'media-src']],
    ['a key and a public line', [{ kind: 'key' }, { kind: 'public' }], ["connect-src 'none'"], ['https:', 'media-src']],
    ['a device (a data: video clip only)', [{ kind: 'device' }], ['media-src data:'], ['media-src data: https:']],
    ['the open internet (pictures, video, fonts, but no socket)', [{ kind: 'open' }], ['img-src data: blob: https:', 'media-src https:', 'font-src data: https:', "connect-src 'none'"], []],
    ['the open internet and a device', [{ kind: 'open' }, { kind: 'device' }], ['media-src data: https:'], []],
  ] as Array<[string, Conn[], string[], string[]]>)('is closed to the network as far as the lines allow: %s', (_n, conns, has, hasNot) => {
    const csp = cspOf(doc('<p>hi</p>', conns));
    for (const d of [
      "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", "form-action 'none'", "base-uri 'none'", "frame-src 'none'", "webrtc 'block'", ...has,
    ]) expect(csp).toContain(d);
    for (const d of hasNot) expect(csp).not.toContain(d);
  });
});

/** Runs the bootstrap the way the frame does, with a fake host window. */
function runBootstrap(html = '<p>hi</p>', connections: Conn[] = [], see = false) {
  const src = /<script>([\s\S]*?)<\/script>/.exec(prepareHostedDocument(html, THEME, KIT, { seed: 1 }, connections, see))?.[1] ?? '';
  const listeners: Record<string, ((e: unknown) => void)[]> = {};
  const attrs = new Set<string>();
  const style = { textContent: '' };
  // A frame the person just clicked in (startSession needs that); a test sets isActive false, or removes
  // userActivation, to be a page acting on its own.
  const win = { addEventListener: (t: string, fn: (e: unknown) => void) => { (listeners[t] ??= []).push(fn); }, navigator: { userActivation: { isActive: true } } } as Record<string, unknown>;
  const posted: Record<string, unknown>[] = [];
  const parent = { postMessage: (m: Record<string, unknown>) => { posted.push(m); } };
  const documentStub = {
    getElementById: () => style, createElement: () => ({}), head: { appendChild: () => {} },
    documentElement: { toggleAttribute: (n: string, on: boolean) => { if (on) attrs.add(n); else attrs.delete(n); } },
  };
  new Function('window', 'document', 'parent', src)(win, documentStub, parent);
  const POPUP = { name: 'popup' }; // a window the page opened holds `opener` and can post back through it
  const deliver = (data: unknown, source: unknown = parent) => { for (const fn of listeners.message ?? []) fn({ data, source }); };
  const key = (e: Record<string, unknown>) => { for (const fn of listeners.keydown ?? []) fn(e); };
  const click = (on: boolean) => { win.navigator = { userActivation: { isActive: on } }; };
  return { yc: win.youcoded as Record<string, any>, posted, deliver, key, win, attrs, style, POPUP, click };
}
const LINES = {
  session: [{ kind: 'session', id: 'start-session', approved: true }],
  chats: (access: 'lookup' | 'full', approved = true) => [{ kind: 'chats', id: 'chats', approved, access }],
  program: (...files: string[]) => files.map((file) => ({ kind: 'program', id: `p-${file}`, file, approved: true })),
};
const settleOnce = async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); };

describe('what a page can call exists only when its line was allowed', () => {
  it('offers start-session, chats (look-up, then full) and program only for approved lines of that kind', () => {
    const absent = (yc: Record<string, unknown>) => [yc.startSession, yc.chats, yc.program];
    expect(absent(runBootstrap().yc)).toEqual([undefined, undefined, undefined]);
    const waiting = runBootstrap('<p>hi</p>', [{ kind: 'session', id: 's', approved: false }, ...LINES.chats('lookup', false), { kind: 'program', id: 'p', file: 'a.mjs', approved: false }]).yc;
    expect(absent(waiting)).toEqual([undefined, undefined, undefined]);
    expect(typeof runBootstrap('<p>hi</p>', LINES.session).yc.startSession).toBe('function');
    expect(Object.keys(runBootstrap('<p>hi</p>', LINES.chats('lookup')).yc.chats).sort()).toEqual(['list', 'resume']);
    // A look-up line has no way to change anything at all.
    expect(Object.keys(runBootstrap('<p>hi</p>', LINES.chats('full')).yc.chats).sort()).toEqual(['list', 'resume', 'setMark', 'setNote', 'setTag']);
    expect(typeof runBootstrap('<p>hi</p>', LINES.program('a.mjs')).yc.program.run).toBe('function');
  });
});

describe('a page believes only the host\'s answer to its own call', () => {
  // [name, the connection lines it needs, how the page asks, the type of the host's answer]
  const CALLS: Array<[string, Conn[], (yc: Record<string, any>) => Promise<unknown>, string]> = [
    ['fetch', [], (yc) => yc.fetch('https://api.example.com/x'), 'youcoded:fetch:result'],
    ['start a session', LINES.session, (yc) => yc.startSession({ prompt: 'Run the weekly update' }), 'youcoded:session:start:result'],
    ['chat list', LINES.chats('lookup'), (yc) => yc.chats.list(), 'youcoded:chats:result'],
    ['program', LINES.program('a.mjs'), (yc) => yc.program.run('a.mjs', ''), 'youcoded:program:result'],
  ];
  it.each(CALLS)('%s: ignores another window, another call\'s id and another kind of answer, then takes the real one', async (_n, lines, call, type) => {
    const r = runBootstrap('<p>hi</p>', lines);
    const p = call(r.yc);
    const id = r.posted[0].id;
    let settled = false;
    void p.then(() => { settled = true; }, () => { settled = true; });
    const answer = { ok: true, status: 200, headers: {}, body: 'real', output: '', exitCode: 0, chats: [] };
    r.deliver({ type, id, result: { ...answer, body: 'forged' } }, r.POPUP);
    r.deliver({ type, id: 'f999', result: answer });
    for (const other of CALLS.map((c) => c[3]).filter((t) => t !== type)) r.deliver({ type: other, id, result: answer });
    await settleOnce();
    expect(settled).toBe(false);
    r.deliver({ type, id, result: answer });
    await expect(p).resolves.toBeDefined();
  });

  it('rejects a fetch with the sentence the app returned, and never invents one', async () => {
    const r = runBootstrap();
    const p = r.yc.fetch('https://nope.example.com/', { method: 'GET' }) as Promise<unknown>;
    expect(r.posted[0]).toMatchObject({ type: 'youcoded:fetch', url: 'https://nope.example.com/', method: 'GET' });
    r.deliver({ type: 'youcoded:fetch:result', id: r.posted[0].id, result: { ok: false, reason: 'not-approved', message: 'The app\'s own sentence.' } });
    await expect(p).rejects.toThrow('The app\'s own sentence.');
  });

  it('hears the refresh button, a data change and a theme change from the host only, and a missing flag means solid', () => {
    const r = runBootstrap();
    let refreshes = 0;
    const seen: unknown[] = [];
    r.yc.onRefresh(() => { refreshes++; });
    r.yc.onData((d: unknown) => { seen.push(d); });
    r.deliver({ type: 'youcoded:refresh' }, r.POPUP);
    r.deliver({ type: 'youcoded:refresh' });
    r.deliver({ type: 'youcoded:data', data: { seed: 2 } });
    expect([refreshes, seen, r.yc.data]).toEqual([1, [{ seed: 2 }], { seed: 2 }]);

    r.deliver({ type: 'youcoded:theme', css: ':root{--a:1}', seeThrough: true });
    expect(r.attrs.has(PAGE_SEE_THROUGH_ATTR)).toBe(true);
    expect(r.style.textContent).toBe(':root{--a:1}');
    r.deliver({ type: 'youcoded:theme', css: ':root{--a:2}', seeThrough: false });
    expect(r.attrs.has(PAGE_SEE_THROUGH_ATTR)).toBe(false);
    r.deliver({ type: 'youcoded:theme', css: 'x', seeThrough: true }, r.POPUP);
    r.deliver({ type: 'youcoded:theme', css: ':root{--a:3}', seeThrough: true });
    r.deliver({ type: 'youcoded:theme', css: ':root{--a:4}' }); // an older host sends no flag: solid, as before
    expect(r.attrs.has(PAGE_SEE_THROUGH_ATTR)).toBe(false);
    expect(r.style.textContent).toBe(':root{--a:4}');
  });
});

describe('a page\'s live socket and video handles', () => {
  it('hands the page a socket that sends only once open, and hears only events for its own ids', () => {
    const { yc, posted, deliver, POPUP } = runBootstrap();
    const states: unknown[][] = [];
    const messages: string[][] = [];
    const sock = yc.socket('http://ha.local:8123/api/websocket', { onState: (...a: unknown[]) => states.push(a), onMessages: (t: string[]) => messages.push(t) });
    expect(posted[0]).toMatchObject({ type: 'youcoded:socket:open', id: 's1', url: 'http://ha.local:8123/api/websocket' });
    expect(sock.send('{"type":"ping"}')).toBe(false); // refused unless 'open': nothing is posted
    expect(posted).toHaveLength(1);
    deliver({ type: 'youcoded:socket:event', id: 's1', kind: 'state', state: 'open' });
    expect(sock.send('{"type":"ping"}')).toBe(true);
    expect(sock.send(42)).toBe(false); // strings only
    expect(posted[1]).toMatchObject({ type: 'youcoded:socket:send', id: 's1', text: '{"type":"ping"}' });
    deliver({ type: 'youcoded:socket:event', id: 's1', kind: 'messages', texts: ['a', 7, 'b'] });
    deliver({ type: 'youcoded:socket:event', id: 's1', kind: 'messages', texts: ['forged'] }, POPUP);
    deliver({ type: 'youcoded:socket:event', id: 's99', kind: 'messages', texts: ['wrong id'] });
    deliver({ type: 'youcoded:socket:event', id: 's99', kind: 'state', state: 'open' });
    expect(messages).toEqual([['a', 'b']]);
    expect(states).toEqual([['open', undefined]]);
    sock.close();
    expect(posted.at(-1)).toMatchObject({ type: 'youcoded:socket:close', id: 's1' });
    deliver({ type: 'youcoded:socket:event', id: 's1', kind: 'messages', texts: ['late'] });
    expect(messages).toHaveLength(1);
  });

  it('hands the page a video whose pictures arrive with an ack, only for its own ids, and closes a picture nobody wants', () => {
    const { yc, posted, deliver, POPUP } = runBootstrap();
    const states: unknown[][] = [];
    const frames: Array<{ bitmap: unknown; ack: () => void }> = [];
    const v = yc.video('ha', 'camera.living_room', { onState: (...a: unknown[]) => states.push(a), onFrame: (bitmap: unknown, ack: () => void) => frames.push({ bitmap, ack }) });
    expect(posted[0]).toEqual({ type: 'youcoded:video:start', id: 'v1', connection: 'ha', target: 'camera.living_room' });
    deliver({ type: 'youcoded:video:event', id: 'v1', kind: 'state', state: 'playing' });
    const bitmap = { close: () => {} };
    deliver({ type: 'youcoded:video:event', id: 'v1', kind: 'frame', n: 7, bitmap });
    expect(frames[0].bitmap).toBe(bitmap);
    frames[0].ack(); frames[0].ack(); // acking twice asks once
    expect(posted.filter((m) => m.type === 'youcoded:video:ack')).toEqual([{ type: 'youcoded:video:ack', id: 'v1', n: 7 }]);
    let closed = 0;
    const unwanted = () => ({ close: () => { closed++; } });
    deliver({ type: 'youcoded:video:event', id: 'v1', kind: 'frame', n: 8, bitmap: unwanted() }, POPUP);
    deliver({ type: 'youcoded:video:event', id: 'v9', kind: 'frame', n: 1, bitmap: unwanted() });
    deliver({ type: 'youcoded:video:event', id: 'v9', kind: 'state', state: 'playing' });
    expect(frames).toHaveLength(1);
    expect(closed).toBe(1); // the picture for an id this page never made is closed; one from another window is just ignored
    expect(states).toEqual([['playing', undefined]]);
    v.stop();
    expect(posted.at(-1)).toEqual({ type: 'youcoded:video:stop', id: 'v1' });
    deliver({ type: 'youcoded:video:event', id: 'v1', kind: 'frame', n: 9, bitmap: unwanted() });
    expect([frames.length, closed]).toEqual([1, 2]);
  });
});

describe('what a page may ask the host for', () => {
  it('starts a session only with a real message and a real click, and passes on the suggested project and the app\'s reason', async () => {
    const { yc, posted, deliver, win, click } = runBootstrap('<p>hi</p>', LINES.session);
    const refused = async (prompt: unknown, reason: string) => expect(await yc.startSession({ prompt })).toEqual({ ok: false, reason });
    for (const bad of ['', '   ', 'x'.repeat(20_001), 42, undefined]) await refused(bad, PAGE_SESSION_REFUSED.badMessage);
    expect(await yc.startSession()).toEqual({ ok: false, reason: PAGE_SESSION_REFUSED.badMessage });
    // Characters that show nothing (or reorder the text) but still reach the model could hide an instruction: refused, not stripped.
    for (const prompt of ['tag\u{E0041}\u{E0042}', 'zero\u200Bwidth', 'join\u200Dme', 'flip\u202Eit', 'iso\u2066late\u2069', 'bom\uFEFF', 'soft\u00ADhyphen', 'word\u2060joiner']) await refused(prompt, PAGE_SESSION_REFUSED.hidden);
    // Only a real click may open the window: not a timer, and an engine that cannot tell counts as no click.
    click(false);
    await refused('on a timer', PAGE_SESSION_REFUSED.noClick);
    win.navigator = {};
    await refused('unknown', PAGE_SESSION_REFUSED.noClick);
    expect(posted).toHaveLength(0);

    click(true);
    void yc.startSession({ prompt: 'x'.repeat(20_000) }); // exactly the limit
    void yc.startSession({ prompt: 'Café ✓ 🙂\nline two\ttab' });
    expect(posted).toHaveLength(2);
    const p = yc.startSession({ prompt: 'Run the weekly update', project: '/home/me/Lab' });
    expect(posted[2]).toEqual({ type: 'youcoded:session:start', id: expect.any(String), prompt: 'Run the weekly update', project: '/home/me/Lab' });
    deliver({ type: 'youcoded:session:start:result', id: posted[2].id, result: { ok: false, reason: 'The app said no.' } });
    await expect(p).resolves.toEqual({ ok: false, reason: 'The app said no.' });
  });

  it('sends chat changes with their arguments, and opening a chat needs a click', async () => {
    const r = runBootstrap('<p>hi</p>', LINES.chats('full'));
    void r.yc.chats.setTag('c1', 'Work', 1);
    void r.yc.chats.setNote('c1', 'hello');
    void r.yc.chats.setMark('c1', 'pinned', false);
    expect(r.posted.map((m) => m.request)).toEqual([
      { op: 'setTag', chat: 'c1', tag: 'Work', on: true },
      { op: 'setNote', chat: 'c1', text: 'hello' },
      { op: 'setMark', chat: 'c1', mark: 'pinned', on: false },
    ]);
    r.click(false);
    expect(await r.yc.chats.resume('c1')).toEqual({ ok: false, reason: PAGE_CHATS_REFUSED.noClick });
    expect(r.posted).toHaveLength(3);
    r.click(true);
    void r.yc.chats.resume('c1');
    expect(r.posted[3].request).toEqual({ op: 'resume', chat: 'c1' });
  });

  it('runs only a file it was allowed, with text input up to the limit (optional), and asks the host for nothing otherwise', async () => {
    const r = runBootstrap('<p>hi</p>', LINES.program('a.mjs', 'b.mjs'));
    const run = r.yc.program.run as (...a: unknown[]) => Promise<unknown>;
    const notAllowed = { ok: false, reason: PAGE_PROGRAM_REFUSED.notAllowed };
    const notValid = { ok: false, reason: PAGE_PROGRAM_REFUSED.badRequest };
    expect(await run('c.mjs', '')).toEqual(notAllowed);
    expect(await run(undefined, '')).toEqual(notAllowed);
    expect(await run('a.mjs', { not: 'text' })).toEqual(notValid);
    expect(await run('a.mjs', 'x'.repeat(1_000_001))).toEqual(notValid);
    expect(r.posted).toHaveLength(0);
    void run('b.mjs', '{"n":1}');
    expect(r.posted[0]).toEqual({ type: 'youcoded:program', id: expect.any(String), file: 'b.mjs', input: '{"n":1}' });
    void run('a.mjs');
    expect(r.posted[1]).toMatchObject({ file: 'a.mjs', input: '' });
  });
});

describe('Escape inside a page', () => {
  afterEach(() => { vi.useRealTimers(); });
  // The page that used Esc (closing its own pop-up) must not also drop the Pages view back to chat.
  it.each([
    ['is forwarded to the app when the page left it alone', 'Escape', false, 1],
    ['is not forwarded when the page handled it, even by a handler that runs after the bootstrap', 'Escape', true, 0],
    ['ignores other keys', 'a', false, 0],
  ])('%s', (_n, k, handledLater, forwarded) => {
    vi.useFakeTimers();
    const { posted, key } = runBootstrap();
    const e = { key: k, defaultPrevented: false };
    key(e);
    e.defaultPrevented = handledLater; // the page's own listener, running after ours
    vi.runAllTimers();
    expect(posted.filter((m) => m.type === 'youcoded:esc')).toHaveLength(forwarded);
  });
});

// A page turns see-through ONLY when the app's page pane is glass AND the person has the page's switch on.
function setPane(wallpaper: boolean, chrome: string | null) {
  const root = document.documentElement;
  if (wallpaper) root.setAttribute('data-wallpaper', ''); else root.removeAttribute('data-wallpaper');
  if (chrome) document.body.setAttribute('data-chrome-style', chrome); else document.body.removeAttribute('data-chrome-style');
}

describe('see-through pages', () => {
  afterEach(() => { setPane(false, null); document.documentElement.removeAttribute(PAGES_SOLID_ATTR); document.documentElement.style.removeProperty('--panels-opacity'); });

  it('is glass only with a wallpaper AND a floating or float chrome style, and never while the Appearance switch is off', () => {
    const glass = (wallpaper: boolean, chrome: string | null) => { setPane(wallpaper, chrome); return paneIsGlass(); };
    expect([glass(true, 'floating'), glass(true, 'float')]).toEqual([true, true]);
    expect([glass(true, 'default'), glass(true, null), glass(false, 'floating'), glass(false, 'float')]).toEqual([false, false, false, false]);
    setPane(true, 'floating');
    document.documentElement.setAttribute(PAGES_SOLID_ATTR, '');
    expect(paneIsGlass()).toBe(false);
    document.documentElement.removeAttribute(PAGES_SOLID_ATTR);
    expect(paneIsGlass()).toBe(true);
  });

  it('bakes the flag into the document from first paint only when asked, and hands over the glass density only while see-through', () => {
    expect(prepareHostedDocument('<p>x</p>', THEME, KIT, null, [], true).startsWith(`<!doctype html><html ${PAGE_SEE_THROUGH_ATTR}><head>`)).toBe(true);
    expect(prepareHostedDocument('<p>x</p>', THEME, KIT, null, [], false)).not.toContain(PAGE_SEE_THROUGH_ATTR + '>');
    expect(prepareHostedDocument('<p>x</p>', THEME, KIT)).not.toContain(`<html ${PAGE_SEE_THROUGH_ATTR}`);
    document.documentElement.style.setProperty('--panels-opacity', '0.72');
    expect(readThemeCss(document.documentElement, true)).toContain('--panels-opacity: 0.72;');
    expect(readThemeCss(document.documentElement, false)).not.toContain('panels-opacity');
    expect(readThemeCss()).not.toContain('panels-opacity');
  });

  it('is reported live when the wallpaper, the chrome style or the Appearance switch changes', async () => {
    setPane(false, 'floating');
    const seen: boolean[] = [];
    const stop = watchThemeCss((_css, see) => seen.push(see));
    const after = async (change: () => void, want: boolean) => { change(); await vi.waitFor(() => expect(seen.at(-1)).toBe(want)); };
    await after(() => setPane(true, 'floating'), true);
    await after(() => document.documentElement.setAttribute(PAGES_SOLID_ATTR, ''), false); // the switch turned OFF
    await after(() => document.documentElement.removeAttribute(PAGES_SOLID_ATTR), true); // and back ON
    await after(() => setPane(true, 'default'), false);
    await after(() => document.body.setAttribute('data-chrome-style', 'floating'), true); // only the body changed
    stop();
  });
});

describe("a page's files", () => {
  const files = (level: string, access: string, approved = true) => [{ kind: 'files', id: 'f', level, access, approved } as never];
  const F = (r: ReturnType<typeof runBootstrap>) => r.yc.files as unknown as Record<string, ((...a: unknown[]) => Promise<Record<string, unknown>>) | undefined>;

  it('gets only the calls its allowed line gives it', () => {
    expect(runBootstrap().yc.files).toBeUndefined();
    expect(runBootstrap('<p>hi</p>', files('pick', 'read', false)).yc.files).toBeUndefined();
    const pickRead = F(runBootstrap('<p>hi</p>', files('pick', 'read')));
    expect(Object.keys(pickRead).sort()).toEqual(['pick', 'read']);
    const remember = F(runBootstrap('<p>hi</p>', files('remember', 'readwrite')));
    expect(Object.keys(remember).sort()).toEqual(['pick', 'read', 'recent', 'save', 'saveAs']);
    const folder = F(runBootstrap('<p>hi</p>', files('folder', 'readwrite')));
    expect(Object.keys(folder).sort()).toEqual(['list', 'makeFolder', 'pick', 'read', 'readPath', 'remove', 'save', 'saveAs', 'writePath']);
    expect(Object.keys(F(runBootstrap('<p>hi</p>', files('all', 'read')))).sort()).toEqual(['list', 'pick', 'read', 'readPath']);
  });

  it('opens a file window only on a real press', async () => {
    const r = runBootstrap('<p>hi</p>', files('pick', 'read'));
    (r.win.navigator as { userActivation: { isActive: boolean } }).userActivation.isActive = false;
    await expect(F(r).pick!()).resolves.toMatchObject({ ok: false });
    expect(r.posted).toHaveLength(0);
  });

  it('sends bytes as base64 and hands bytes back as a Uint8Array', async () => {
    const r = runBootstrap('<p>hi</p>', files('folder', 'readwrite'));
    void F(r).writePath!('a.bin', new Uint8Array([104, 105]));
    expect(r.posted[0]).toMatchObject({ type: 'youcoded:files', request: { op: 'writePath', path: 'a.bin', data: 'aGk=', encoding: 'base64', replace: false } });
    const p = F(r).readPath!('a.bin', { as: 'bytes' });
    const id = r.posted[1].id;
    // Another kind's answer with the same id settles nothing.
    r.deliver({ type: 'youcoded:program:result', id, result: { ok: true } });
    r.deliver({ type: 'youcoded:files:result', id, result: { ok: true, op: 'readPath', data: 'aGk=', encoding: 'base64' } });
    const got = await p;
    expect(Array.from(got.data as Uint8Array)).toEqual([104, 105]);
  });
});

describe("a page's automation button", () => {
  /** The bootstrap with a fake page holding one marked button. */
  function run(withButton = true) {
    const src = /<script>([\s\S]*?)<\/script>/.exec(prepareHostedDocument('<p>hi</p>', THEME, KIT))?.[1] ?? '';
    const winListeners: ((e: unknown) => void)[] = [];
    const docListeners: Record<string, ((e: unknown) => void)[]> = {};
    const attrs: Record<string, string> = { 'data-yc-automation': 'Shopping list' };
    const button = {
      disabled: false, title: '' as string | undefined,
      getAttribute: (n: string) => attrs[n] ?? null,
      setAttribute: (n: string, v: string) => { attrs[n] = v; },
      removeAttribute: (n: string) => { if (n === 'title') button.title = undefined; else delete attrs[n]; },
      closest: () => button,
    };
    const documentStub = {
      getElementById: () => null, createElement: () => ({}), head: { appendChild: () => {} }, readyState: 'complete',
      querySelector: () => (withButton ? button : null),
      querySelectorAll: () => (withButton ? [button] : []),
      addEventListener: (t: string, fn: (e: unknown) => void) => { (docListeners[t] ??= []).push(fn); },
    };
    const posted: Record<string, unknown>[] = [];
    const parent = { postMessage: (m: Record<string, unknown>) => { posted.push(m); } };
    const win = { addEventListener: (_t: string, fn: (e: unknown) => void) => winListeners.push(fn) } as Record<string, any>;
    new Function('window', 'document', 'parent', src)(win, documentStub, parent);
    return {
      win, button, attrs, posted,
      deliver: (data: unknown, source: unknown = parent) => winListeners.forEach((fn) => fn({ data, source })),
      click: () => (docListeners.click ?? []).forEach((fn) => fn({ target: button })),
    };
  }

  it('asks the app about its automations only when the page has a marked button', () => {
    expect(run(true).posted).toEqual([{ type: 'youcoded:automation', id: 'a1', op: 'list' }]);
    expect(run(false).posted).toEqual([]);
  });

  it('a press starts the automation by the name on the button', () => {
    const { posted, click } = run();
    click();
    expect(posted[1]).toEqual({ type: 'youcoded:automation', id: 'a2', op: 'run', job: 'Shopping list' });
  });

  it('shows running, waiting and the daily limit as the app reports them, and cannot be pressed while greyed', () => {
    const { button, attrs, posted, deliver, click } = run();
    deliver({ type: 'youcoded:automations', jobs: [{ id: 'j1', name: 'Shopping list', state: 'running' }] });
    expect(attrs['data-yc-run']).toBe('running');
    expect(button.disabled).toBe(true);
    deliver({ type: 'youcoded:automations', jobs: [{ id: 'j1', name: 'Shopping list', state: 'waiting', message: 'Waiting for your OK' }] });
    expect(attrs['data-yc-run']).toBe('waiting');
    expect(button.disabled).toBe(false);
    expect(button.title).toBe('Waiting for your OK');
    deliver({ type: 'youcoded:automations', jobs: [{ id: 'j1', name: 'Shopping list', state: 'limit', message: 'Daily limit reached. 20 of 20 runs today. It can run again tomorrow.' }] });
    expect(button.disabled).toBe(true);
    expect(button.title).toMatch(/Daily limit reached/);
    click();
    expect(posted).toHaveLength(1); // only the opening question: the greyed press sent nothing
    // Not from the app: ignored.
    deliver({ type: 'youcoded:automations', jobs: [] }, { name: 'popup' });
    expect(attrs['data-yc-run']).toBe('limit');
  });

  it("gives the page's own code the result of a start, from the app only", async () => {
    const { win, posted, deliver } = run(false);
    const started = win.youcoded.automations.run('Shopping list');
    const id = posted.at(-1)!.id;
    deliver({ type: 'youcoded:automation:result', id, result: { ok: true } }, { name: 'popup' }); // ignored
    deliver({ type: 'youcoded:automation:result', id, result: { ok: false, message: 'Its last run is still going.' } });
    expect(await started).toEqual({ ok: false, message: 'Its last run is still going.' });
    win.youcoded.automations.event('list-changed', { n: 3 });
    expect(posted.at(-1)).toMatchObject({ op: 'event', event: 'list-changed', data: '{"n":3}' });
  });
});

// A personal page's own Copy, Print and errors: each was dropped by the sandbox with nothing said.
describe('what the sandbox would drop in silence', () => {
  it('copies through the app on a press, and tells the page when it did not', async () => {
    const { win, posted, deliver } = runBootstrap();
    const clip = (win.navigator as { clipboard: { writeText(t: string): Promise<void> } }).clipboard;
    const done = clip.writeText('hello');
    expect(posted[0]).toMatchObject({ type: 'youcoded:copy', text: 'hello' });
    deliver({ type: 'youcoded:copy:result', id: posted[0].id, result: { ok: true } });
    await expect(done).resolves.toBeUndefined();
    const refused = clip.writeText('again');
    deliver({ type: 'youcoded:copy:result', id: posted[1].id, result: { ok: false } });
    await expect(refused).rejects.toThrow('could not be copied');
    (win.navigator as { userActivation: { isActive: boolean } }).userActivation.isActive = false;
    await expect(clip.writeText('on a timer')).rejects.toThrow('presses something');
    expect(posted).toHaveLength(2);
  });

  it('reports print, and only the first script error', () => {
    const src = /<script>([\s\S]*?)<\/script>/.exec(prepareHostedDocument('<p>hi</p>', THEME, KIT))![1];
    const listeners: Record<string, ((e: unknown) => void)[]> = {};
    const win = { addEventListener: (t: string, fn: (e: unknown) => void) => { (listeners[t] ??= []).push(fn); }, navigator: {} } as Record<string, unknown>;
    const posted: Record<string, unknown>[] = [];
    new Function('window', 'document', 'parent', src)(win, { getElementById: () => null }, { postMessage: (m: Record<string, unknown>) => { posted.push(m); } });
    (win.print as () => void)();
    for (const fn of listeners.error) fn({ message: 'ResizeObserver loop limit exceeded' });
    for (const fn of listeners.error) fn({ message: 'Uncaught ReferenceError: draw is not defined' });
    for (const fn of listeners.unhandledrejection) fn({ reason: new Error('later') });
    expect(posted.map((m) => [m.type, m.kind, m.text])).toEqual([
      ['youcoded:blocked', 'print', ''],
      ['youcoded:blocked', 'error', 'Uncaught ReferenceError: draw is not defined'],
    ]);
  });
});

describe('the copy request', () => {
  it('carries the app’s key, and its script takes itself out of the page before the page’s own code runs', () => {
    const doc = prepareHostedDocument('<p>x</p>', '', '');
    expect(doc).toContain(JSON.stringify(PAGE_COPY_KEY));
    expect(doc.indexOf('document.currentScript.remove()')).toBeGreaterThan(-1);
    expect(doc.indexOf('document.currentScript.remove()')).toBeLessThan(doc.indexOf('<p>x</p>'));
  });
});
