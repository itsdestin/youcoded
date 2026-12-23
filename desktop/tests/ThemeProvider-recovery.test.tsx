// @vitest-environment jsdom
// The theme you chose must survive a theme file that cannot be read, a preview that came and went,
// an abandoned preview, and a theme folder removed while the app is open.
import React from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThemeProvider, useTheme } from '../src/renderer/state/theme-context';
import midnight from '../src/renderer/themes/builtin/midnight.json';

const theme = (slug: string) => JSON.stringify({ ...midnight, slug, name: slug });
let installed: string[];
let broken: Set<string>;
let storage: Map<string, string>;
let reload: Array<(slug: string) => void>;
let persist: ReturnType<typeof vi.fn>;
const wrapper = ({ children }: { children: React.ReactNode }) => <ThemeProvider>{children}</ThemeProvider>;
const flush = async () => { await act(async () => {}); };
const mount = async () => { const view = renderHook(() => useTheme(), { wrapper }); await flush(); return view; };
const pushReload = async (slug: string) => { await act(async () => { reload.forEach((cb) => cb(slug)); }); };
const themeWrites = () => persist.mock.calls.map((c) => c[0]).filter((p) => 'theme' in p);

beforeEach(() => {
  storage = new Map();
  vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) });
  installed = []; broken = new Set(); reload = []; persist = vi.fn();
  (window as any).claude = {
    theme: {
      list: async () => [...installed],
      readFile: async (slug: string) => {
        if (!installed.includes(slug)) throw new Error('missing');
        return broken.has(slug) ? '{ half a file' : theme(slug);
      },
      onReload: (cb: (s: string) => void) => { reload.push(cb); return () => { reload = reload.filter((x) => x !== cb); }; },
    },
    appearance: { get: async () => null, set: persist, broadcast: vi.fn() },
  };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('a theme that fails to read at launch keeps your choice, and comes back once fixed', async () => {
  installed = ['mine']; broken.add('mine');
  storage.set('youcoded-theme', 'mine');
  const view = await mount();
  expect(view.result.current.theme).toBe('mine');
  expect(themeWrites()).toEqual([]);
  broken.clear();
  await pushReload('mine');
  expect(view.result.current.activeTheme.slug).toBe('mine');
});

it('a second preview reverts to the theme you picked in between, not an older one', async () => {
  installed = ['first', 'second'];
  storage.set('youcoded-theme', 'first');
  const view = await mount();
  installed.push('_preview');
  await pushReload('_preview');
  act(() => view.result.current.setTheme('second'));
  await pushReload('_preview');
  installed = ['first', 'second'];
  await pushReload('_preview');
  expect(view.result.current.theme).toBe('second');
});

it('an abandoned preview stops taking over once you pick another theme, until it changes again', async () => {
  installed = ['mine', '_preview'];
  storage.set('youcoded-theme', 'mine');
  const first = await mount();
  expect(first.result.current.theme).toBe('_preview');
  act(() => first.result.current.setTheme('mine'));
  first.unmount();

  const second = await mount();
  expect(second.result.current.theme).toBe('mine');
  await pushReload('_preview');
  expect(second.result.current.theme).toBe('_preview');
  second.unmount();
  expect((await mount()).result.current.theme).toBe('_preview');
});

it('a theme folder removed while the app is open leaves the list, and the look falls back', async () => {
  installed = ['mine', 'other'];
  storage.set('youcoded-theme', 'mine');
  const view = await mount();
  installed = ['mine'];
  await pushReload('other');
  expect(view.result.current.allThemes.some((t) => t.slug === 'other')).toBe(false);
  expect(view.result.current.theme).toBe('mine');
  installed = [];
  await pushReload('mine');
  await flush();
  expect(view.result.current.allThemes.some((t) => t.slug === 'mine')).toBe(false);
  expect(view.result.current.theme).not.toBe('mine');
});

// A phone is told "Theme not found" as an ordinary answer, and gets null when no answer came at all.
const asPhone = () => {
  (window as any).claude.theme.readFile = async (slug: string) =>
    (installed.includes(slug) ? theme(slug) : { ok: false, error: 'Theme not found' });
};

it('a removed theme leaves the list on a phone too', async () => {
  installed = ['mine', 'other']; asPhone();
  storage.set('youcoded-theme', 'mine');
  const view = await mount();
  installed = ['mine'];
  await pushReload('other');
  await flush();
  expect(view.result.current.allThemes.some((t) => t.slug === 'other')).toBe(false);
});

it('a phone that loses the computer mid-reload removes nothing and changes no choice', async () => {
  installed = ['mine']; asPhone();
  storage.set('youcoded-theme', 'mine');
  const view = await mount();
  // What the phone's page does with a dropped connection: the read answers null, the list answers empty.
  (window as any).claude.theme.readFile = async () => null;
  (window as any).claude.theme.list = async () => [];
  await pushReload('mine');
  await flush();
  expect(view.result.current.allThemes.some((t) => t.slug === 'mine')).toBe(true);
  expect(view.result.current.theme).toBe('mine');
  expect(themeWrites()).toEqual([]);
});

// Chromium keeps the picture it already has for an address (seen: no second request), so a replaced
// wallpaper needs a new one.
it('a hot reload gives the theme\'s pictures a new address, which a later full reload keeps', async () => {
  installed = ['pic'];
  storage.set('youcoded-theme', 'pic');
  const withWallpaper = JSON.stringify({ ...midnight, slug: 'pic', name: 'pic', background: { type: 'image', value: 'assets/wall.png' } });
  (window as any).claude.theme.readFile = async () => withWallpaper;
  const view = await mount();
  const url = () => view.result.current.activeTheme.background?.value;
  expect(url()).toBe('theme-asset://pic/assets/wall.png');
  await pushReload('pic');
  expect(url()).toBe('theme-asset://pic/assets/wall.png?v=1');
  await act(async () => { await view.result.current.reloadUserThemes(); });
  expect(url()).toBe('theme-asset://pic/assets/wall.png?v=1');
});
