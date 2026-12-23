// @vitest-environment jsdom
// Before the app's scripts load, the stylesheet paints its light default: index.html must use the last theme's colours.
import React from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { applyThemeToDom } from '../src/renderer/themes/theme-engine';
import { ThemeProvider } from '../src/renderer/state/theme-context';

const html = readFileSync(resolve(__dirname, '../src/renderer/index.html'), 'utf8');
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes('yc-boot-theme'))!;
const boot = (search: string) => new Function('location', script)({ search });
const painted = () => document.documentElement.style.getPropertyValue('--canvas');

const tokens = (colour: string) => Object.fromEntries(['canvas', 'panel', 'inset', 'well', 'accent', 'on-accent', 'fg', 'fg-2', 'fg-dim', 'fg-muted', 'fg-faint', 'edge', 'edge-dim', 'scrollbar-thumb', 'scrollbar-hover'].map((k) => [k, colour]));
const mine = { slug: 'mine', name: 'Mine', dark: true, tokens: tokens('#123456') } as never;
/** A new page: nothing on <html> but what the next launch's inline script puts there. */
const newPage = () => { for (const a of ['style', 'data-theme', 'data-theme-mode']) document.documentElement.removeAttribute(a); };

describe('boot colours', () => {
  let store: Map<string, string>;
  beforeEach(() => {
    store = new Map();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); }, key: (i: number) => [...store.keys()][i] ?? null, get length() { return store.size; } });
    newPage();
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it('the next launch paints the colours the theme was applied with', () => {
    applyThemeToDom(mine);
    newPage();
    boot('');
    expect(painted()).toBe('#123456');
    expect(document.documentElement.style.getPropertyValue('--fg')).toBe('#123456');
    expect(document.documentElement.getAttribute('data-theme-mode')).toBe('dark');
  });

  it('leaves a buddy window clear, and a first launch alone', () => {
    boot('');
    expect(painted()).toBe('');
    applyThemeToDom(mine);
    newPage();
    boot('?mode=buddy-mascot');
    expect(painted()).toBe('');
  });

  it('a downloaded theme still being read is not covered by the built-in stand-in', async () => {
    applyThemeToDom(mine);
    newPage();
    boot('');
    store.set('youcoded-theme', 'mine');
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    (window as any).claude = { theme: { list: () => new Promise(() => {}), onReload: () => () => {} } };
    render(React.createElement(ThemeProvider, null, null));
    await act(async () => {});
    expect(painted()).toBe('#123456');
    expect(JSON.parse(store.get('yc-boot-theme')!).vars['--canvas']).toBe('#123456');
  });
});
