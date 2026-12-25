// @vitest-environment jsdom
// A live theme preview can always be left, shows only where the theme is being built, and is never listed as yours.
import React from 'react';
import { act, cleanup, fireEvent, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThemeProvider, useTheme, noteThemeBuild } from '../src/renderer/state/theme-context';
import { ThemePreviewBar } from '../src/renderer/components/ThemePreviewBar';
import { setConnectionMode } from '../src/renderer/platform';
import { synthesizeLocalThemeEntries } from '../src/main/local-theme-synthesizer';
import { THEME_NEW_CHAT } from '../src/renderer/components/pages/PageCreateDialog';
import midnight from '../src/renderer/themes/builtin/midnight.json';

const theme = (slug: string) => JSON.stringify({ ...midnight, slug, name: slug });
let installed: string[];
let storage: Map<string, string>;
let reload: Array<(slug: string) => void>;
const wrapper = ({ children }: { children: React.ReactNode }) => <ThemeProvider><ThemePreviewBar />{children}</ThemeProvider>;
const flush = async () => { await act(async () => {}); };
const mount = async () => { const view = renderHook(() => useTheme(), { wrapper }); await flush(); return view; };
const pushReload = async (slug: string) => { await act(async () => { reload.forEach((cb) => cb(slug)); }); };

beforeEach(() => {
  storage = new Map([['youcoded-theme', 'mine']]);
  vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) });
  sessionStorage.clear();
  installed = ['mine', '_preview']; reload = [];
  (window as any).claude = {
    theme: {
      list: async () => [...installed],
      readFile: async (slug: string) => theme(slug),
      onReload: (cb: (s: string) => void) => { reload.push(cb); return () => { reload = reload.filter((x) => x !== cb); }; },
    },
    appearance: { get: async () => null, set: vi.fn(), broadcast: vi.fn() },
  };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); setConnectionMode('local'); });

it('Undo on the preview bar goes back to your theme', async () => {
  const view = await mount();
  expect(view.result.current.theme).toBe('_preview');
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
  expect(view.result.current.theme).toBe('mine');
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
});

it('Keep puts the bar away and stays on the preview until it changes again', async () => {
  const view = await mount();
  fireEvent.click(screen.getByRole('button', { name: 'Keep' }));
  expect(view.result.current.theme).toBe('_preview');
  expect(screen.queryByText('Previewing')).toBeNull();
  await pushReload('_preview');
  expect(screen.getByText('Previewing')).toBeTruthy();
});

it('a phone that connects later is not taken over by a preview on the computer', async () => {
  setConnectionMode('remote');
  const view = await mount();
  expect(view.result.current.theme).toBe('mine');
  await pushReload('_preview');
  expect(view.result.current.theme).toBe('mine');
});

it('a phone the theme is being built from still shows the preview', async () => {
  setConnectionMode('remote');
  const view = await mount();
  noteThemeBuild('/theme-builder a rainy window');
  await pushReload('_preview');
  expect(view.result.current.theme).toBe('_preview');
});

it('a build started from the command list (the full skill name) counts too', async () => {
  setConnectionMode('remote');
  const view = await mount();
  noteThemeBuild('/theme-builder-notes');
  await pushReload('_preview');
  expect(view.result.current.theme).toBe('mine');
  noteThemeBuild('/wecoded-themes-plugin:theme-builder');
  await pushReload('_preview');
  expect(view.result.current.theme).toBe('_preview');
});

it('the preview folder is not listed as an installed theme of yours', () => {
  const entries = synthesizeLocalThemeEntries([], [{ slug: '_preview', manifest: {}, hasPreview: false }, { slug: 'mine', manifest: {}, hasPreview: false }]);
  expect(entries.map((e) => e.slug)).toEqual(['mine']);
});

it('the new-theme dialog says to describe the theme', () => {
  expect(THEME_NEW_CHAT.subtitle).toBe('Pick a folder and a model. Then describe your theme in the message box and send it.');
});
