// @vitest-environment jsdom
import React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { LOOK_PERSIST_MS, ThemeProvider, useTheme } from '../src/renderer/state/theme-context';
import { REMOTE_RECONNECTED_EVENT } from '../src/renderer/remote-events';
import midnight from '../src/renderer/themes/builtin/midnight.json';

const slug = 'devils-garden';
const raw = JSON.stringify({ ...midnight, slug, name: 'Devils Garden' });
let installed: string[];
let sync: Array<(prefs: { theme: string }) => void>;
let reload: Array<(slug: string) => void>;
let read: ReturnType<typeof vi.fn>;
let persist: ReturnType<typeof vi.fn>;
let broadcast: ReturnType<typeof vi.fn>;
const wrapper = ({ children }: { children: React.ReactNode }) => <ThemeProvider>{children}</ThemeProvider>;
const mount = () => renderHook(() => useTheme(), { wrapper });
const flush = async () => { await act(async () => {}); };
beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) });
  installed = []; sync = []; reload = [];
  read = vi.fn(async () => raw);
  persist = vi.fn();
  broadcast = vi.fn((prefs) => sync.forEach(cb => cb(prefs)));
  (window as any).claude = {
    theme: { list: vi.fn(async () => [...installed]), readFile: read,
      onReload: (cb: (slug: string) => void) => { reload.push(cb); return () => {}; } },
    appearance: { get: vi.fn(async () => null), set: persist, broadcast,
      onSync: (cb: (prefs: { theme: string }) => void) => { sync.push(cb); return () => {}; } },
  };
});
it.each(['before reload', 'during reload', 'after reload'])('two providers apply a newly installed theme: sync %s', async order => {
  const main = mount(); const buddy = mount(); await flush();
  installed = [slug];
  await act(async () => { await main.result.current.reloadUserThemes(); });
  let finish!: (raw: string) => void;
  if (order === 'during reload') {
    read.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));
    act(() => reload[1](slug));
  }
  if (order === 'after reload') { act(() => reload[1](slug)); await flush(); }
  act(() => main.result.current.setTheme(slug));
  if (order === 'during reload') { read.mockResolvedValue(raw); await act(async () => finish(raw)); }
  await waitFor(() => expect(buddy.result.current.activeTheme.slug).toBe(slug));
  expect(main.result.current.theme).toBe(slug);
  expect(persist.mock.calls).toEqual([[{ theme: slug }]]);
});
it.each(['resolve', 'reject'])('late incoming read cannot override a user selection (%s)', async outcome => {
  const buddy = mount(); await flush();
  let resolve!: (raw: string) => void; let reject!: (e: Error) => void;
  read.mockImplementation(() => new Promise<string>((a, b) => { resolve = a; reject = b; }));
  act(() => sync[0]({ theme: slug }));
  act(() => buddy.result.current.setTheme('dark'));
  await act(async () => { if (outcome === 'resolve') resolve(raw); else reject(new Error('missing')); });
  expect(buddy.result.current.theme).toBe('dark');
  expect(persist.mock.calls).toEqual([[{ theme: 'dark' }]]);
});
it('unknown peer theme never persists a fallback, and a newer sync wins', async () => {
  const buddy = mount(); await flush();
  read.mockRejectedValue(new Error('missing'));
  act(() => sync[0]({ theme: slug })); await flush();
  expect(persist).not.toHaveBeenCalled();
  act(() => sync[0]({ theme: 'dark' })); await flush();
  expect(buddy.result.current.theme).toBe('dark');
});
it.each([false, true])('cycling cancels a delayed incoming theme (preview exit: %s)', async preview => {
  const buddy = mount(); await flush();
  if (preview) {
    read.mockResolvedValueOnce(JSON.stringify({ ...midnight, slug: '_preview' }));
    act(() => reload[0]('_preview')); await flush();
    expect(buddy.result.current.theme).toBe('_preview');
  }
  let finish!: (raw: string) => void;
  read.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));
  act(() => sync[0]({ theme: slug }));
  // Real IPC excludes the originating window from its own broadcast.
  broadcast.mockImplementation(() => {});
  act(() => buddy.result.current.cycleTheme());
  const chosen = buddy.result.current.theme;
  await act(async () => finish(raw));
  expect(buddy.result.current.theme).toBe(chosen);
});
it('a broadcast with a blank or non-text theme changes nothing', async () => {
  const buddy = mount(); await flush();
  const before = buddy.result.current.theme;
  read.mockClear();
  act(() => sync[0]({ theme: '' }));
  act(() => sync[0]({ theme: 7 } as any)); await flush();
  expect(buddy.result.current.theme).toBe(before);
  expect(read).not.toHaveBeenCalled();
});
it('a newer unknown sync wins over an older delayed read', async () => {
  const buddy = mount(); await flush();
  let finish!: (raw: string) => void;
  read.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));
  act(() => sync[0]({ theme: slug }));
  const newer = 'newer-theme';
  read.mockResolvedValue(JSON.stringify({ ...midnight, slug: newer }));
  act(() => sync[0]({ theme: newer })); await flush();
  await act(async () => finish(raw));
  expect(buddy.result.current.activeTheme.slug).toBe(newer);
  expect(persist).not.toHaveBeenCalled();
});
it('late startup preferences cannot override a user selection', async () => {
  let finish!: (prefs: { theme: string }) => void;
  (window as any).claude.appearance.get = () => new Promise(resolve => { finish = resolve; });
  const buddy = mount(); await flush();
  act(() => buddy.result.current.setTheme('dark'));
  await act(async () => finish({ theme: slug }));
  expect(buddy.result.current.theme).toBe('dark');
});
it('explicit refresh still resets an uninstalled active theme', async () => {
  installed = [slug]; const main = mount(); await flush();
  act(() => main.result.current.setTheme(slug)); await flush(); persist.mockClear();
  installed = [];
  await act(async () => { await main.result.current.reloadUserThemes(); });
  // Falls back to the new-install default: the YouCoded pair by the computer's light/dark
  // setting (jsdom has no dark preference, so YouCoded).
  expect(main.result.current.theme).toBe('youcoded');
  expect(persist).toHaveBeenCalledWith({ theme: 'youcoded' });
});

// Perf B11 (2026-09-24): a Look-slider drag (Fine-tune glass, roundness) calls
// setLookOverrides every tick, and each disk write blocks the main process. The
// screen and peer windows update per tick; the disk write is a trailing throttle
// that never loses the final value.
const lookWrites = () => persist.mock.calls.filter(([p]) => 'lookOverrides' in p).map(([p]) => p.lookOverrides);
const blur = (v: number) => ({ glass: 'custom' as const, glassCustom: { 'panels-blur': v } });
it('a Look-slider drag updates live per tick but writes to disk at most once per throttle window, ending on the last value', async () => {
  const main = mount(); await flush();
  vi.useFakeTimers();
  try {
    broadcast.mockImplementation(() => {}); // real IPC excludes the origin window
    for (let v = 1; v <= 10; v++) act(() => main.result.current.setLookOverrides(blur(v)));
    // Live: every tick reached peers at once; nothing written yet.
    expect(broadcast).toHaveBeenCalledTimes(10);
    expect(broadcast).toHaveBeenLastCalledWith({ lookOverrides: blur(10) });
    expect(lookWrites()).toEqual([]);
    act(() => { vi.advanceTimersByTime(LOOK_PERSIST_MS); });
    expect(lookWrites()).toEqual([blur(10)]);
    // A long drag keeps saving every window, not only once it stops.
    for (let v = 11; v <= 20; v++) {
      act(() => main.result.current.setLookOverrides(blur(v)));
      act(() => { vi.advanceTimersByTime(LOOK_PERSIST_MS / 5); });
    }
    act(() => { vi.advanceTimersByTime(LOOK_PERSIST_MS); });
    const writes = lookWrites();
    // 10 ticks over 2 throttle windows: the first write plus at most 3 more, not 10.
    expect(writes.length).toBeLessThanOrEqual(4);
    expect(writes.length).toBeGreaterThan(1);
    expect(writes.at(-1)).toEqual(blur(20));
    act(() => { vi.advanceTimersByTime(LOOK_PERSIST_MS * 5); });
    expect(lookWrites().length).toBe(writes.length); // idle after the last write
  } finally { vi.useRealTimers(); }
});
it.each(['unmount', 'beforeunload', 'pagehide'])('a pending Look write is flushed on %s', async how => {
  const main = mount(); await flush();
  vi.useFakeTimers();
  try {
    broadcast.mockImplementation(() => {});
    act(() => main.result.current.setLookOverrides({ roundness: 0.4 }));
    act(() => main.result.current.setLookOverrides({ roundness: 0.7 }));
    expect(lookWrites()).toEqual([]);
    if (how === 'unmount') main.unmount();
    else window.dispatchEvent(new Event(how));
    expect(lookWrites()).toEqual([{ roundness: 0.7 }]);
    act(() => { vi.advanceTimersByTime(LOOK_PERSIST_MS * 2); });
    expect(lookWrites()).toHaveLength(1); // the flush cancelled the timer
  } finally { vi.useRealTimers(); }
});
it('a newer Look edit from a peer window cancels our older pending write', async () => {
  const main = mount(); await flush();
  vi.useFakeTimers();
  try {
    broadcast.mockImplementation(() => {});
    act(() => main.result.current.setLookOverrides(blur(3)));
    act(() => sync[0]({ lookOverrides: { ...blur(3), chromeStyle: 'float' } } as any));
    act(() => { vi.advanceTimersByTime(LOOK_PERSIST_MS * 2); });
    expect(lookWrites()).toEqual([]);
    expect(main.result.current.lookOverrides.chromeStyle).toBe('float');
  } finally { vi.useRealTimers(); }
});
// "Show theme background behind pages" (owner, 2026-10-05): ONE global switch, default ON, kept in the appearance file like
// Reduced effects, and mirrored on <html> (data-pages-solid = OFF) so open pages and Office follow it live.
it('pages see-through: default on, persisted to appearance, mirrored on <html>, and a peer window\'s change applies live', async () => {
  const main = mount(); await flush();
  expect(main.result.current.pagesSeeThrough).toBe(true);
  expect(document.documentElement.hasAttribute('data-pages-solid')).toBe(false);
  act(() => main.result.current.setPagesSeeThrough(false));
  expect(persist).toHaveBeenLastCalledWith({ pagesSeeThrough: false });
  expect(document.documentElement.hasAttribute('data-pages-solid')).toBe(true);
  act(() => main.result.current.setPagesSeeThrough(true));
  expect(persist).toHaveBeenLastCalledWith({ pagesSeeThrough: true });
  expect(document.documentElement.hasAttribute('data-pages-solid')).toBe(false);
  act(() => sync[0]({ pagesSeeThrough: false } as any));
  expect(main.result.current.pagesSeeThrough).toBe(false);
  expect(document.documentElement.hasAttribute('data-pages-solid')).toBe(true);
  main.unmount();
  document.documentElement.removeAttribute('data-pages-solid');
});
it('pages see-through: a saved OFF is read back from the appearance file on launch', async () => {
  (window as any).claude.appearance.get = vi.fn(async () => ({ pagesSeeThrough: false }));
  const main = mount(); await flush();
  await waitFor(() => expect(main.result.current.pagesSeeThrough).toBe(false));
  main.unmount();
  document.documentElement.removeAttribute('data-pages-solid');
});
it('a phone that slept through a theme change picks it up when the connection comes back (sync-fix3)', async () => {
  // The push that carries a theme change is never replayed to a screen that was away, so the reconnect must ask again.
  const phone = mount(); await flush();
  expect(phone.result.current.theme).not.toBe(slug);
  installed = [slug];   // also installed on the computer while the phone was away
  (window as any).claude.appearance.get.mockResolvedValue({ theme: slug, reducedEffects: true });
  await act(async () => { window.dispatchEvent(new Event(REMOTE_RECONNECTED_EVENT)); });
  await waitFor(() => expect(phone.result.current.theme).toBe(slug));
  expect(phone.result.current.reducedEffects).toBe(true);
});
it('a reconnect whose theme-file read FAILS keeps the theme and never writes the appearance back (sync-fix3 review)', async () => {
  installed = [slug];
  const phone = mount(); await flush();
  act(() => phone.result.current.setTheme(slug)); await flush();
  await waitFor(() => expect(phone.result.current.theme).toBe(slug));
  persist.mockClear(); broadcast.mockClear();
  (window as any).claude.appearance.get.mockResolvedValue({ theme: slug });
  read.mockRejectedValue(new Error('link just came back'));
  await act(async () => { window.dispatchEvent(new Event(REMOTE_RECONNECTED_EVENT)); });
  // settle: a NEGATIVE check — a reset to the default would land within this window, and nothing should.
  await act(async () => { await new Promise((r) => setTimeout(r, 150)); });
  expect(phone.result.current.theme).toBe(slug);          // not reset to the default
  expect(phone.result.current.activeTheme.slug).toBe(slug);
  expect(persist).not.toHaveBeenCalled();                  // and nothing is written for every other screen
});
it('a reconnect that finds the theme really gone shows the default here but still does not write it for every screen', async () => {
  installed = [slug];
  const phone = mount(); await flush();
  act(() => phone.result.current.setTheme(slug)); await flush();
  await waitFor(() => expect(phone.result.current.theme).toBe(slug));
  persist.mockClear();
  installed = [];                                          // uninstalled on the computer while away
  (window as any).claude.appearance.get.mockResolvedValue(null);
  await act(async () => { window.dispatchEvent(new Event(REMOTE_RECONNECTED_EVENT)); });
  await waitFor(() => expect(phone.result.current.theme).not.toBe(slug));
  expect(persist).not.toHaveBeenCalled();
});

// Final review F47 (Destin picked it on final-review#Q-6, "load lazily"): the YouCoded pair's
// glass buddy drawings become data: URLs only when something reads them, not at import in
// every window. Each pose still reads as a plain, stable string.
it('builds each built-in mascot pose on first read, once, as a plain string property', () => {
  const encode = vi.spyOn(globalThis, 'encodeURIComponent');
  // No provider: the context's default value carries the built-in themes.
  const { result } = renderHook(() => useTheme());
  const yc = result.current.allThemes.find((t) => t.slug === 'youcoded');
  expect(yc?.mascot).toBeDefined();
  const before = encode.mock.calls.length;
  const rig = yc!.mascot!.rig;
  expect(rig).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);
  expect(encode.mock.calls.length).toBe(before + 1); // only the pose that was read
  expect(yc!.mascot!.rig).toBe(rig); // kept: the same string every read
  expect(encode.mock.calls.length).toBe(before + 1);
  // Readers that copy or serialise the mascot still see every pose.
  expect(Object.keys({ ...yc!.mascot })).toEqual(['rig', 'idle', 'welcome', 'inquisitive', 'shocked']);
  expect(JSON.parse(JSON.stringify(yc!.mascot)).idle).toMatch(/^data:image\/svg\+xml/);
  encode.mockRestore();
});

// ── the theme engine, driven the way a user does: choose, relaunch, change elsewhere, break a theme file ──
const paintMode = () => document.documentElement.getAttribute('data-theme-mode');
it('choosing a theme repaints the page, and the repaint follows the next choice', async () => {
  const main = mount(); await flush();
  act(() => main.result.current.setTheme('light'));
  await waitFor(() => expect(paintMode()).toBe('light'));
  expect(document.documentElement.getAttribute('data-theme')).toBe('light');
  act(() => main.result.current.setTheme('midnight'));
  await waitFor(() => expect(paintMode()).toBe('dark'));
  expect(document.documentElement.getAttribute('data-theme')).toBe('midnight');
  main.unmount();
});
it('relaunching brings back every saved appearance choice, and a saved theme that no longer exists shows the default without erasing the choice', async () => {
  (window as any).claude.appearance.get = vi.fn(async () => ({
    theme: 'gone-theme', reducedEffects: true, showTimestamps: true, showTurnMetadata: true, showDeletedArtifacts: true, contextDisplay: 'tokens',
    themeCycle: ['light', 'dark'], lookOverrides: { roundness: 0.5 },
  }));
  read.mockRejectedValue(new Error('missing'));
  const main = mount(); await flush();
  await waitFor(() => expect(main.result.current.showTimestamps).toBe(true));
  const v = main.result.current;
  expect([v.reducedEffects, v.showTurnMetadata, v.showDeletedArtifacts, v.contextDisplay, v.cycleList])
    .toEqual([true, true, true, 'tokens', ['light', 'dark']]);
  // The theme file is gone: something real is drawn, and nothing is saved over the user's choice.
  expect(main.result.current.allThemes.some((t) => t.slug === main.result.current.activeTheme.slug)).toBe(true);
  expect(persist).not.toHaveBeenCalled();
  expect(v.lookOverrides.roundness).toBe(0.5);
  main.unmount();
  // The next launch in this browser has them at once, before the appearance file answers.
  (window as any).claude.appearance.get = vi.fn(() => new Promise(() => {}));
  const next = mount(); await flush();
  const n = next.result.current;
  expect([n.showTimestamps, n.showTurnMetadata, n.showDeletedArtifacts, n.reducedEffects, n.contextDisplay]).toEqual([true, true, true, true, 'tokens']);
  next.unmount();
});
it('a first launch with no saved choice shows the install default and does not save it as a choice', async () => {
  (window as any).claude.appearance.get = vi.fn(async () => ({ defaultTheme: 'midnight' }));
  const main = mount(); await flush();
  await waitFor(() => expect(main.result.current.theme).toBe('midnight'));
  expect(persist).not.toHaveBeenCalled();
  main.unmount();
});
it.each([
  ['a choice already made on this screen is not replaced by the install default', { defaultTheme: 'midnight' }, 'light', 'light'],
  ['a theme saved in the file wins over the install default', { defaultTheme: 'midnight', theme: 'dark' }, null, 'dark'],
])('%s', async (_n, prefs, stored, shown) => {
  if (stored) localStorage.setItem('youcoded-theme', stored);
  (window as any).claude.appearance.get = vi.fn(async () => prefs);
  const main = mount(); await flush();
  await waitFor(() => expect(main.result.current.theme).toBe(shown));
  main.unmount();
});
it('a change made in another window reaches this one, and is kept for the next launch', async () => {
  const main = mount(); await flush();
  act(() => sync[0]({
    reducedEffects: true, showTimestamps: true, showTurnMetadata: true, showDeletedArtifacts: true, contextDisplay: 'tokens',
    themeCycle: ['dark', 'light'], lookOverrides: { roundness: 0.5 },
  } as any));
  const v = main.result.current;
  expect([v.reducedEffects, v.showTimestamps, v.showTurnMetadata, v.showDeletedArtifacts, v.contextDisplay, v.cycleList])
    .toEqual([true, true, true, true, 'tokens', ['dark', 'light']]);
  expect(v.lookOverrides.roundness).toBe(0.5);
  main.unmount();
  // A second launch in this same browser reads the kept copy before the appearance file answers.
  (window as any).claude.appearance.get = vi.fn(() => new Promise(() => {}));
  const next = mount(); await flush();
  const n = next.result.current;
  expect([n.showTimestamps, n.showTurnMetadata, n.showDeletedArtifacts, n.contextDisplay, n.reducedEffects, n.cycleList, n.lookOverrides.roundness])
    .toEqual([true, true, true, 'tokens', true, ['dark', 'light'], 0.5]);
  next.unmount();
});
it('a theme file that arrives broken leaves the theme in use alone; a good update to the theme in use repaints it', async () => {
  installed = [slug]; const main = mount(); await flush();
  act(() => main.result.current.setTheme(slug)); await flush();
  read.mockResolvedValueOnce('{ this is not a theme');
  act(() => reload[0](slug)); await flush();
  expect(main.result.current.theme).toBe(slug);
  expect(main.result.current.activeTheme.name).toBe('Devils Garden');
  read.mockResolvedValueOnce(JSON.stringify({ ...midnight, slug, name: 'Devils Garden Two' }));
  act(() => reload[0](slug)); await flush();
  await waitFor(() => expect(main.result.current.activeTheme.name).toBe('Devils Garden Two'));
  main.unmount();
});
it('a theme being built (preview) takes over the screen, and deleting it returns to the theme the user had', async () => {
  const main = mount(); await flush();
  act(() => main.result.current.setTheme('light')); await flush();
  read.mockResolvedValueOnce(JSON.stringify({ ...midnight, slug: '_preview' }));
  act(() => reload[0]('_preview')); await flush();
  expect(main.result.current.theme).toBe('_preview');
  read.mockRejectedValueOnce(new Error('folder deleted'));
  // The newest subscription: the provider re-subscribes as the preview state changes.
  act(() => reload.at(-1)!('_preview')); await flush();
  await waitFor(() => expect(main.result.current.theme).toBe('light'));
  main.unmount();
});
