// @vitest-environment jsdom
// The terminal pane a person sees (TerminalView), mounted for real with only xterm, its addons and the platform
// faked. The host connection is a full fake `window.claude`, so the REAL output / reset / raw-bytes hooks run.
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, waitFor } from '@testing-library/react';

// ---- fake xterm (superset of what every scenario needs) ----
const terminalCtorArgs: any[] = [];
const terminals: any[] = [];
const webgls: any[] = [];
const intersectSpy = vi.fn();            // xterm's private render-pause switch (real-xterm pin: xterm-render-pause.test.ts)
const clearAtlasSpy = vi.fn();
const onDataSpy = vi.fn();
const writeSpy = vi.fn();
const resetSpy = vi.fn();
const scrollToBottomSpy = vi.fn();
let scrollCbs: Array<() => void> = [];
let grid: { cols?: number; rows: number } = { rows: 24 };
let proposed = { cols: 80, rows: 24 };
let noWebgl = false;
let fallbackRenderers = 0;               // replacement DOM renderers built by a layer disposed under a live terminal
// Null = the fake reports no character cell. Set = the cell each drawing mode measures (WebGL rounds, DOM is exact).
let cells: { webgl: { width: number; height: number }; dom: { width: number; height: number }; char: { width: number; height: number } } | null = null;
let theme: any = null;

vi.mock('@xterm/xterm', () => ({
  Terminal: vi.fn(function (this: any, opts: any) {
    terminalCtorArgs.push(opts); terminals.push(this);
    this._core = { _renderService: { _handleIntersectionChange: intersectSpy } };
    if (cells) {
      this._core._renderService.dimensions = { css: { cell: cells.dom } };
      this._core._charSizeService = cells.char;
      this.element = document.createElement('div');
      this.resize = vi.fn((c: number, r: number) => { this.cols = c; this.rows = r; });
    }
    this._addons = [];
    this.loadAddon = vi.fn((a: any) => {
      this._addons.push(a);
      if (!webgls.includes(a)) return;
      a.__term = this;
      if (cells) this._core._renderService.dimensions = { css: { cell: cells.webgl } };
    });
    this.open = vi.fn();
    this.unicode = { activeVersion: '11', register: vi.fn() };
    this.attachCustomKeyEventHandler = vi.fn();
    this.onData = onDataSpy;
    this.onScroll = vi.fn((cb: () => void) => { scrollCbs.push(cb); return { dispose: vi.fn() }; });
    this.write = writeSpy; this.reset = resetSpy; this.scrollToBottom = scrollToBottomSpy;
    this.refresh = vi.fn(); this.focus = vi.fn(); this.blur = vi.fn();
    this.dispose = vi.fn(() => { this._disposed = true; for (const a of this._addons) a.dispose?.(); });
    this.clearTextureAtlas = clearAtlasSpy;
    this.hasSelection = vi.fn().mockReturnValue(false);
    this.getSelection = vi.fn().mockReturnValue('');
    this.paste = vi.fn();
    this.options = {};
    this.cols = grid.cols; this.rows = grid.rows;
    this.buffer = { active: { length: 5000, viewportY: 100, ydisp: 100 } };
    this.scrollLines = vi.fn();
  }),
}));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: vi.fn(function (this: any) { this.fit = vi.fn(); this.proposeDimensions = vi.fn(() => proposed); }) }));
vi.mock('@xterm/addon-unicode11', () => ({ Unicode11Addon: vi.fn(function (this: any) { this.activate = (t: any) => t.unicode.register({ version: '11', wcwidth: () => 1, charProperties: () => 2 }); }) }));
vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: vi.fn(function (this: any) {
    if (noWebgl) throw new Error('WebGL2 not supported');
    webgls.push(this);
    this.onContextLoss = vi.fn();
    // Like the real addon: disposing builds a replacement DOM renderer unless the terminal is already gone.
    this.dispose = vi.fn(() => {
      if (this.__disposed) return;
      this.__disposed = true;
      const t = this.__term;
      if (!t || t._disposed) return;
      fallbackRenderers++;
      if (cells) t._core._renderService.dimensions = { css: { cell: cells.dom } };
    });
    this.loseContext = vi.fn();
    const lose = { loseContext: this.loseContext };
    this._renderer = { _gl: { getExtension: (n: string) => (n === 'WEBGL_lose_context' ? lose : null) } };
  }),
}));
vi.mock('@xterm/xterm/css/xterm.css', () => ({}));
vi.mock('../src/renderer/platform', () => ({
  isAndroid: vi.fn().mockReturnValue(false),
  isTouchDevice: vi.fn().mockReturnValue(false),
  isRemoteMode: vi.fn().mockReturnValue(false),
  getPlatform: vi.fn().mockReturnValue('electron'),
  getCapabilities: vi.fn().mockReturnValue({ terminalTransport: 'text', nativeWindows: false }),
}));
vi.mock('../src/renderer/state/theme-context', () => ({ useTheme: () => ({ activeTheme: theme, reducedEffects: false }) }));
// The REAL atlas counter is kept (the perf rig reads it); only terminal bookkeeping is stubbed.
vi.mock('../src/renderer/hooks/terminal-registry', async () => ({
  ...(await vi.importActual<typeof import('../src/renderer/hooks/terminal-registry')>('../src/renderer/hooks/terminal-registry')),
  registerTerminal: vi.fn(), unregisterTerminal: vi.fn(), notifyBufferReady: vi.fn(),
}));

// The UNMEMOISED component: the theme test delivers a new theme by re-rendering with identical props.
import { UnmemoizedTerminalView as TerminalView } from '../src/renderer/components/TerminalView';
import * as platform from '../src/renderer/platform';
import { getAtlasClears } from '../src/renderer/hooks/terminal-registry';
import { webglLayerCount, WEBGL_LAYER_LIMIT } from '../src/renderer/components/terminal-webgl';
import { renderTerminalScreen } from '../src/renderer/dev/workbench/fixtures/terminal-screen';
import { applyThemeToDom } from '../src/renderer/themes/theme-engine';
import type { ThemeDefinition } from '../src/renderer/themes/theme-types';
import { HIDDEN_BURST, DOC_HIDDEN_CAP } from '../src/renderer/hooks/terminal-feeder';
import '../src/renderer/bootstrap/terminal-bridge'; // installs window.__terminalRegistry

if (typeof (globalThis as any).ResizeObserver === 'undefined') {
  (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
}

// ---- the fake host connection ----
let host: ReturnType<typeof makeHost>;
function makeHost() {
  const h = {
    subs: [] as string[],                                   // 'reset:s1' / 'output:s1' / 'raw:s1' in subscription order
    out: {} as Record<string, (d: string) => void>,
    reset: {} as Record<string, () => void>,
    session: { signalReady: vi.fn(), sendInput: vi.fn(), resize: vi.fn(), ackOutput: vi.fn(), requestRepaint: vi.fn() },
    on: {} as any,
    off: vi.fn(),
  };
  const sub = (kind: string, table: Record<string, any>) => (sid: string, cb: any) => { h.subs.push(`${kind}:${sid}`); table[sid] = cb; return () => { delete table[sid]; }; };
  h.on = { ptyOutputForSession: sub('output', h.out), ptyResetForSession: sub('reset', h.reset), ptyRawBytesForSession: sub('raw', {}) };
  return h;
}
const say = (sid: string, text: string) => host.out[sid](text);
const acks = (sid = 's1') => host.session.ackOutput.mock.calls.filter((c) => c[0] === sid).map((c) => c[1]);
const resizes = (sid: string) => host.session.resize.mock.calls.filter((c) => c[0] === sid).map((c) => [c[1], c[2]]);

// ---- layout / window stubs (jsdom lays nothing out) ----
let restores: Array<() => void> = [];
function stub(target: object, prop: string, get: (this: any) => any) {
  const orig = Object.getOwnPropertyDescriptor(target, prop);
  Object.defineProperty(target, prop, { configurable: true, get });
  restores.push(() => { if (orig) Object.defineProperty(target, prop, orig); else delete (target as any)[prop]; });
}
let box = { w: 600, h: 600 };
/** Give every element a size so a fit actually runs (a collapsed 0x0 box skips it). */
const layout = (w = 600, h = 600) => { box = { w, h }; stub(HTMLElement.prototype, 'clientWidth', () => box.w); stub(HTMLElement.prototype, 'clientHeight', () => box.h); };
const setWindow = (w: number, h: number) => { stub(window, 'innerWidth', () => w); stub(window, 'innerHeight', () => h); };
const refit = () => { window.dispatchEvent(new Event('resize')); vi.advanceTimersByTime(120); };
const settle = () => vi.advanceTimersByTime(100 + 120);   // the mount fit, then the resize debounce
const setUrl = (s: string) => window.history.replaceState({}, '', `/${s}`);

const caps = (c: object) => vi.mocked(platform.getCapabilities).mockReturnValue({ terminalTransport: 'text', nativeWindows: false, ...c } as any);
const T = (id: string, visible: boolean) => <TerminalView key={id} sessionId={id} visible={visible} />;
const ui = (id = 's1', visible = true) => T(id, visible);
const many = (ids: string[], vis: (id: string) => boolean) => <>{ids.map((id) => T(id, vis(id)))}</>;
const hiddenIds = (n: number) => Array.from({ length: n }, (_, i) => `f${i}`);
const fillHidden = (n: number) => render(many(hiddenIds(n), () => false));

function makeTheme(background: ThemeDefinition['background']): ThemeDefinition {
  const tokens = { canvas: '#0D0F1A', panel: '#141726', inset: '#1F2440', well: '#0D0F1A', accent: '#7C6AF7', 'on-accent': '#FFFFFF', fg: '#C4BFFF', 'fg-2': '#9090C0', 'fg-dim': '#6060A0', 'fg-muted': '#404070', 'fg-faint': '#282848', edge: '#2A2F55', 'edge-dim': '#2A2F5580', 'scrollbar-thumb': '#2A2F55', 'scrollbar-hover': '#3A3F70' };
  return { name: 'T', slug: 't', dark: true, tokens, background };
}

beforeEach(() => {
  for (const a of [terminalCtorArgs, terminals, webgls]) a.length = 0;
  scrollCbs = []; grid = { rows: 24 }; proposed = { cols: 80, rows: 24 }; noWebgl = false; cells = null; theme = null; fallbackRenderers = 0;
  for (const s of [intersectSpy, clearAtlasSpy, onDataSpy, writeSpy, resetSpy, scrollToBottomSpy]) s.mockReset();
  vi.mocked(platform.getPlatform).mockReturnValue('electron');
  vi.mocked(platform.isAndroid).mockReturnValue(false);
  vi.mocked(platform.isRemoteMode).mockReturnValue(false);
  caps({});
  try { localStorage.clear(); } catch { /* no storage */ }
  host = makeHost();
  (window as any).claude = host;
});
afterEach(() => {
  cleanup();
  restores.reverse().forEach((r) => r()); restores = [];
  vi.useRealTimers(); vi.unstubAllGlobals();
  setUrl('');
  document.documentElement.removeAttribute('style'); document.documentElement.removeAttribute('data-wallpaper');
  delete (window as any).claude;
});

describe('what the program prints', () => {
  it('is drawn in order, acknowledged only once drawn, and a reset starts a clean screen', () => {
    const finish: Array<() => void> = [];
    writeSpy.mockImplementation((_d: string, cb?: () => void) => { if (cb) finish.push(cb); });
    render(ui());
    // WHY: the reset listener must exist first, because the host replays a backlog (which can hold a reset) to the first output listener.
    expect(host.subs.indexOf('reset:s1')).toBeGreaterThan(-1);
    expect(host.subs.indexOf('reset:s1')).toBeLessThan(host.subs.indexOf('output:s1'));

    say('s1', 'hello'); say('s1', 'world!!');
    expect(writeSpy.mock.calls.map((c) => c[0])).toEqual(['hello', 'world!!']);
    expect(acks()).toEqual([]);                       // xterm has not finished: the program is not told to send more
    finish[0](); finish[1]();
    expect(acks()).toEqual([5, 7]);

    host.reset.s1();
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(scrollToBottomSpy).toHaveBeenCalledTimes(1);
    say('s1', 'fresh');
    expect(writeSpy.mock.calls.at(-1)![0]).toBe('fresh');
    cleanup();
    render(ui('s2', false));                          // a hidden terminal still takes in output: the prompt detector reads it
    say('s2', 'Trust this folder?');
    expect(writeSpy).toHaveBeenLastCalledWith('Trust this folder?', expect.any(Function));
  });

  it('a flood of scrolling costs one scroll-bar update per frame, and a hidden terminal none', () => {
    const q: Array<() => void> = [];
    vi.stubGlobal('requestAnimationFrame', (fn: () => void) => { q.push(fn); return q.length; });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    render(ui('s1', true));
    q.length = 0;
    for (let i = 0; i < 2000; i++) scrollCbs.forEach((cb) => cb());
    expect(q.length).toBe(1);
    q.shift()!();
    for (let i = 0; i < 10; i++) scrollCbs.forEach((cb) => cb());
    expect(q.length).toBe(1);                         // the next frame can schedule again
    cleanup();
    q.length = 0; scrollCbs = [];
    render(ui('s2', false));
    q.length = 0;
    for (let i = 0; i < 500; i++) scrollCbs.forEach((cb) => cb());
    expect(q.length).toBe(0);
  });

  // WHY a real flood: only the desktop's own window may hold output back from a hidden terminal (it has a brake to pull);
  // a phone or remote browser takes everything at once.
  it.each([[true, 'the desktop window holds a sustained flood back until the terminal is shown'], [false, 'a phone or remote browser takes it all at once']])(
    'hidden flood, desktop window=%s: %s', (desktop) => {
      caps({ nativeWindows: desktop });
      // WHY a frozen clock: the hidden allowance refills with real time (512 K chars a second), so on a busy
      // machine the second ~0.84 M chunk could arrive >1 s after the first and pass in full (verify, load 36).
      const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
      // WHY a queue: answering "drawn" from inside the write nests one call per slice, and a long backlog then runs
      // out of stack on a busy machine. Draining in a loop keeps the same order, still synchronous, but flat.
      const drawnCbs: Array<() => void> = []; let draining = false;
      writeSpy.mockImplementation((_d: string, cb?: () => void) => {
        if (cb) drawnCbs.push(cb);
        if (draining) return;
        draining = true; while (drawnCbs.length) drawnCbs.shift()!(); draining = false;
      });
      const { rerender } = render(ui('s1', false));
      const chunk = 'x'.repeat(Math.floor(HIDDEN_BURST * 0.8));
      say('s1', chunk); say('s1', chunk);
      const drawn = () => writeSpy.mock.calls.reduce((n, c) => n + (c[0] as string).length, 0);
      if (desktop) expect(drawn()).toBeLessThan(chunk.length * 2); else expect(drawn()).toBe(chunk.length * 2);
      rerender(ui('s1', true));
      expect(drawn()).toBe(chunk.length * 2);         // never dropped, only delayed
      expect(acks().reduce((a, b) => a + b, 0)).toBe(chunk.length * 2);
      clock.mockRestore();
    });

  it('text cut out of a backlog while the window was out of sight asks the host for one repaint when it is back', () => {
    caps({ nativeWindows: true });
    let state: 'hidden' | 'visible' = 'hidden';
    stub(document, 'visibilityState', () => state);
    render(ui('s1', true));
    // Redraw-style output (relative cursor moves) past the held-back limit, so the oldest part is cut.
    const redraw = ('\x1b[2K\x1b[1Aabcdefghij\n').repeat(40000);
    for (let i = 0; i < Math.ceil((DOC_HIDDEN_CAP * 1.3) / redraw.length); i++) say('s1', redraw);
    expect(host.session.requestRepaint).not.toHaveBeenCalled();
    state = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    expect(host.session.requestRepaint).toHaveBeenCalledWith('s1');
  });
});
describe('which stream and input the pane uses on each device', () => {
  // WHY a table: a phone browser and an Android app paired to a computer still get TEXT (the computer never sends raw
  // bytes); only a host that says raw-bytes does. Listening for the wrong stream draws a blank terminal.
  it.each([
    ['the computer app', { platform: 'electron' }, { stdin: true, stream: 'output' }],
    ['a laptop browser (remote access)', { platform: 'desktop' }, { stdin: true, stream: 'output' }],
    ['a phone browser', { platform: 'browser' }, { stdin: false, stream: 'output' }],
    ['the Android app paired to a computer', { platform: 'android', android: true, remote: true }, { stdin: false, stream: 'output' }],
    ['a host that sends raw bytes', { platform: 'android', transport: 'raw-bytes' }, { stdin: false, stream: 'raw' }],
  ] as const)('%s', (_name, d: any, want) => {
    vi.mocked(platform.getPlatform).mockReturnValue(d.platform);
    vi.mocked(platform.isAndroid).mockReturnValue(!!d.android);
    vi.mocked(platform.isRemoteMode).mockReturnValue(!!d.remote);
    if (d.transport) caps({ terminalTransport: d.transport });
    render(ui());
    expect(host.subs.filter((s) => /^(output|raw):/.test(s))).toEqual([`${want.stream}:s1`]);
    expect(!!terminalCtorArgs[0].disableStdin).toBe(!want.stdin);
    expect(onDataSpy.mock.calls.length > 0).toBe(want.stdin);
  });

  it('a laptop browser gets the same terminal font size as the computer app', () => {
    render(ui());
    const size = terminalCtorArgs[0].fontSize;
    cleanup(); terminalCtorArgs.length = 0;
    vi.mocked(platform.getPlatform).mockReturnValue('desktop' as any);
    render(ui());
    expect(terminalCtorArgs[0].fontSize).toBe(size);
  });

  it('typing or pasting reaches the program only while this terminal is the one on screen', () => {
    const { rerender } = render(ui('s1', false));
    const typed = onDataSpy.mock.calls[0][0] as (d: string) => void;
    typed('pasted while hidden');                     // xterm hears pastes even hidden: they would reach Claude Code twice
    expect(host.session.sendInput).not.toHaveBeenCalled();
    rerender(ui('s1', true));
    typed('typed while shown');
    expect(host.session.sendInput.mock.calls).toEqual([['s1', 'typed while shown']]);
  });
});
describe('hiding and showing the terminal', () => {
  it('a hidden terminal starts with drawing paused, showing repaints the whole screen, hiding pauses again', () => {
    const verdict = () => intersectSpy.mock.calls.at(-1)?.[0];
    const { rerender } = render(ui('s1', false));
    expect(verdict()).toEqual({ isIntersecting: false });
    terminals[0].refresh.mockClear();
    rerender(ui('s1', true));
    expect(verdict()).toEqual({ isIntersecting: true });
    expect(terminals[0].refresh).toHaveBeenCalledWith(0, 23);
    rerender(ui('s1', false));
    expect(verdict()).toEqual({ isIntersecting: false });
    cleanup(); intersectSpy.mockReset();
    render(ui('s2', true));
    expect(intersectSpy).not.toHaveBeenCalled();      // a terminal mounted on screen is left alone
  });

  // WHY: one WebGL texture can go bad (solid black glyphs) with no event; clearing the atlas is the only remedy. It runs on
  // every return to the screen but never on mount (a new chat joins a warm shared atlas) and never on hide.
  it.each([true, false])('heals the glyph atlas on every return to the screen, one for one with the perf counter (WebGL available=%s)', (webgl) => {
    noWebgl = !webgl;
    const bridge = (window as any).__terminalRegistry;
    const c0 = getAtlasClears();
    const { rerender } = render(ui('s1', true));
    rerender(ui('s1', false));
    expect(clearAtlasSpy).not.toHaveBeenCalled();     // mounting and hiding heal nothing
    expect(getAtlasClears()).toBe(c0);
    rerender(ui('s1', true));
    rerender(ui('s1', false));
    rerender(ui('s1', true));
    expect(clearAtlasSpy).toHaveBeenCalledTimes(2);
    expect(getAtlasClears() - c0).toBe(2);
    expect(bridge.atlasClears).toBe(getAtlasClears());   // a live getter, as the rig reads it
  });

  it('a window resize heals the atlas once it settles, but the first fit after mount does not', () => {
    vi.useFakeTimers(); layout();
    render(ui('s1', false));
    settle();
    expect(host.session.resize).toHaveBeenCalledWith('s1', 80, 24);
    expect(clearAtlasSpy).not.toHaveBeenCalled();
    const c0 = getAtlasClears();
    proposed = { cols: 100, rows: 30 };
    window.dispatchEvent(new Event('resize'));
    expect(clearAtlasSpy).not.toHaveBeenCalled();     // still debouncing: a drag re-rasterizes once, not per tick
    vi.advanceTimersByTime(120);
    expect(host.session.resize).toHaveBeenLastCalledWith('s1', 100, 30);
    expect(clearAtlasSpy).toHaveBeenCalledTimes(1);
    expect(getAtlasClears() - c0).toBe(1);
  });

  it('a new theme with a wallpaper recolours the open terminal in place instead of rebuilding it', async () => {
    const flat = makeTheme(undefined); applyThemeToDom(flat); theme = flat;
    const { rerender } = render(ui());
    expect(terminalCtorArgs[0].theme.background).toBe('#0D0F1A');
    const wall = makeTheme({ type: 'image', value: 'theme-asset://meadow/wallpaper.jpg' }); applyThemeToDom(wall); theme = wall;
    rerender(ui());
    expect(terminals).toHaveLength(1);
    expect(terminals[0].dispose).not.toHaveBeenCalled();
    await waitFor(() => expect(terminals[0].options.theme?.background).toBe('#141726'));
  });
});
describe('the practice screen in the UI workbench', () => {
  beforeEach(() => { grid = { cols: 100, rows: 30 }; proposed = { cols: 100, rows: 30 }; });

  it('is written once, sized to the grid, only after a fit actually ran', async () => {
    layout(1200, 700); setUrl('?mode=workbench');
    render(ui());
    await waitFor(() => expect(writeSpy).toHaveBeenCalledTimes(1));
    expect(writeSpy.mock.calls[0][0]).toBe(renderTerminalScreen(100, 30));
    window.dispatchEvent(new Event('resize')); window.dispatchEvent(new Event('resize'));
    await new Promise((r) => setTimeout(r, 50));      // settle: later fits must not write it again
    expect(writeSpy).toHaveBeenCalledTimes(1);
  });

  it.each([['a collapsed 0x0 container skips the fit, so nothing is written', '?mode=workbench', 0], ['the real app never writes it, even with a backing option in the URL', '?termBacking=solid90', 1200]])(
    '%s', async (_n, url, w) => {
      layout(w, w ? 700 : 0); setUrl(url);
      render(ui());
      await new Promise((r) => setTimeout(r, 300));  // settle: past the 100 ms fit timer and any import it started
      expect(writeSpy).not.toHaveBeenCalled();
    });
});
describe('program size when the chrome over the terminal changes', () => {
  beforeEach(() => { vi.useFakeTimers(); layout(360, 600); setWindow(360, 788); });

  it('on a phone a taller message box keeps the program at its size, but turning the phone resizes it', () => {
    vi.mocked(platform.getPlatform).mockReturnValue('android');
    proposed = { cols: 47, rows: 35 };
    render(ui());
    settle();
    expect(resizes('s1')).toEqual([[47, 35]]);
    box.h = 570; proposed = { cols: 47, rows: 33 }; refit();   // a second line in the message box
    box.h = 600; proposed = { cols: 47, rows: 35 }; refit();   // and back to one
    expect(resizes('s1')).toEqual([[47, 35]]);                 // Claude Code would print lines twice on a resize
    setWindow(788, 360); proposed = { cols: 110, rows: 12 }; refit();
    expect(host.session.resize).toHaveBeenLastCalledWith('s1', 110, 12);
  });

  it('on the computer every new fit still resizes the program', () => {
    proposed = { cols: 100, rows: 35 };
    render(ui());
    settle();
    proposed = { cols: 100, rows: 33 }; refit();
    expect(host.session.resize).toHaveBeenLastCalledWith('s1', 100, 33);
  });
});
describe('the WebGL layer pool (16 per window)', () => {
  const lose = (w: any) => w.onContextLoss.mock.calls[0][0] as () => void;
  it('below the limit a hidden terminal builds its layer at mount and keeps it; the 17th starts without one but still takes in output', () => {
    const { rerender } = render(ui('one', false));
    rerender(ui('one', true)); rerender(ui('one', false));
    expect(webgls).toHaveLength(1);
    expect(webgls[0].dispose).not.toHaveBeenCalled();
    cleanup(); webgls.length = 0;
    writeSpy.mockImplementation((_d: string, cb?: () => void) => { cb?.(); });
    fillHidden(WEBGL_LAYER_LIMIT);
    render(ui('extra', false));
    expect(webglLayerCount()).toBe(WEBGL_LAYER_LIMIT);
    expect(webgls).toHaveLength(WEBGL_LAYER_LIMIT);
    say('extra', 'hello');                            // no layer, yet xterm still parses and the program's brake still gets answers
    expect(writeSpy).toHaveBeenCalledWith('hello', expect.any(Function));
    expect(acks('extra')).toEqual([5]);
  });

  it('showing a terminal without a layer takes the one of the hidden terminal shown least recently; that fresh layer skips the atlas heal', () => {
    const ids = hiddenIds(WEBGL_LAYER_LIMIT);
    const fill = render(many(ids, () => false));
    for (const active of [...ids, null]) fill.rerender(many(ids, (id) => id === active));   // f0 was shown longest ago
    clearAtlasSpy.mockClear();
    const { rerender } = render(ui('extra', false));
    rerender(ui('extra', true));
    expect(webgls[0].dispose).toHaveBeenCalledTimes(1);
    expect(webgls[0].loseContext).toHaveBeenCalledTimes(1);   // handed back to the browser at once
    expect(webgls.slice(1, WEBGL_LAYER_LIMIT).every((w) => !w.dispose.mock.calls.length)).toBe(true);
    expect(webgls).toHaveLength(WEBGL_LAYER_LIMIT + 1);
    expect(terminals.at(-1).loadAddon).toHaveBeenCalledWith(webgls.at(-1));
    expect(webglLayerCount()).toBe(WEBGL_LAYER_LIMIT);
    expect(clearAtlasSpy).not.toHaveBeenCalled();     // a brand-new texture cannot be a bad old one
    rerender(ui('extra', false)); rerender(ui('extra', true));
    expect(clearAtlasSpy).toHaveBeenCalledTimes(1);   // once it keeps its layer, it heals as before
    // A loss event from a layer the pool already took back is ignored.
    lose(webgls[0])();
    expect(webgls).toHaveLength(WEBGL_LAYER_LIMIT + 1);
  });

  it('a terminal on screen never loses its layer; after more than 16 were shown at once, hiding one trims back to 16', () => {
    const ids = Array.from({ length: WEBGL_LAYER_LIMIT + 1 }, (_, i) => `v${i}`);
    const { rerender } = render(many(ids, () => true));
    expect(webglLayerCount()).toBe(WEBGL_LAYER_LIMIT + 1);
    expect(webgls.every((w) => !w.dispose.mock.calls.length)).toBe(true);
    rerender(many(ids, (id) => id !== 'v3'));
    expect(webglLayerCount()).toBe(WEBGL_LAYER_LIMIT);
    expect(webgls[3].loseContext).toHaveBeenCalledTimes(1);
  });

  it('closing a chat hands its context back and frees its slot without building a replacement drawing for the dying terminal', () => {
    const { unmount } = render(many(['a', 'b', 'c'], (id) => id === 'a'));
    unmount();
    expect(fallbackRenderers).toBe(0);
    expect(webgls.every((w) => w.dispose.mock.calls.length >= 1 && w.loseContext.mock.calls.length === 1)).toBe(true);
    expect(webglLayerCount()).toBe(0);
  });

  it('a lost context is rebuilt and repainted; after three losses in a row it stays on plain drawing for good', () => {
    const { rerender } = render(ui());
    terminals[0].refresh.mockClear();
    lose(webgls[0])();
    expect(webgls).toHaveLength(2);
    expect(terminals[0].refresh).toHaveBeenCalledWith(0, 23);
    expect(webglLayerCount()).toBe(1);
    lose(webgls.at(-1))(); lose(webgls.at(-1))();
    expect(webgls).toHaveLength(4);                   // the first plus three retries
    lose(webgls.at(-1))();                            // a fourth loss: give up
    expect(webgls).toHaveLength(4);
    expect(webglLayerCount()).toBe(0);
    rerender(ui('s1', false)); rerender(ui('s1', true));
    expect(webgls).toHaveLength(4);                   // showing it again does not retry
  });
});
describe('hidden phone terminals without a WebGL layer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    cells = { webgl: { width: 7, height: 15 }, dom: { width: 7.2, height: 15.1 }, char: { width: 7.2, height: 15 } };
    vi.mocked(platform.getPlatform).mockReturnValue('android');
    // Every terminal's grid box is collapsed to 0x0 while hidden; the box it would fill when shown is 360x600.
    stub(HTMLElement.prototype, 'clientWidth', function (this: HTMLElement) { return this.hasAttribute('data-term-backing') ? 0 : 360; });
    stub(HTMLElement.prototype, 'clientHeight', function (this: HTMLElement) { return this.hasAttribute('data-term-backing') ? 0 : 600; });
  });

  // WHY: plain drawing measures a slightly wider cell than WebGL. A terminal without a layer must still propose the size it
  // would with one, or its program is resized while hidden and again when shown, and Claude Code prints its screen twice.
  it('proposes the same size as one with a layer, is not resized by a re-fit, and is not resized again when shown', () => {
    fillHidden(WEBGL_LAYER_LIMIT);
    const { rerender } = render(ui('extra', false));
    settle();
    expect(webgls).toHaveLength(WEBGL_LAYER_LIMIT);   // "extra" has no layer
    expect(resizes('f0')).toEqual([[49, 40]]);        // (360 - 14 scrollbar) / 7 wide, 600 / 15 tall
    expect(resizes('extra')).toEqual(resizes('f0'));
    rerender(ui('extra', true));   // takes f0's layer: f0 is on plain drawing now
    expect(webgls[0].dispose).toHaveBeenCalledTimes(1);
    settle(); refit();                                // a soft keyboard re-fits every terminal without changing the window
    expect(resizes('f0')).toEqual([[49, 40]]);
    expect(resizes('extra')).toEqual([[49, 40]]);
  });

  it('a chat opened in the background with no WebGL measurement for this zoom keeps its program size', () => {
    fillHidden(WEBGL_LAYER_LIMIT);
    settle();
    stub(window, 'devicePixelRatio', () => 2);
    render(ui('extra', false));
    settle();
    expect(resizes('extra')).toEqual([]);
  });
});
