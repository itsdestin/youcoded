// @vitest-environment jsdom
// Before the app's scripts load, the stylesheet paints its light default: index.html must use the last theme's colour.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { applyThemeToDom } from '../src/renderer/themes/theme-engine';

const html = readFileSync(resolve(__dirname, '../src/renderer/index.html'), 'utf8');
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes('youcoded-boot-canvas'))!;
const boot = (search: string) => new Function('location', script)({ search });
const painted = () => document.documentElement.style.getPropertyValue('--canvas');

const tokens = Object.fromEntries(['canvas', 'panel', 'inset', 'well', 'accent', 'on-accent', 'fg', 'fg-2', 'fg-dim', 'fg-muted', 'fg-faint', 'edge', 'edge-dim', 'scrollbar-thumb', 'scrollbar-hover'].map((k) => [k, '#123456']));

describe('boot canvas colour', () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } });
    document.documentElement.removeAttribute('style');
  });

  it('the next launch paints the colour the theme was applied with', () => {
    applyThemeToDom({ slug: 'mine', name: 'Mine', dark: true, tokens } as never);
    document.documentElement.removeAttribute('style');
    boot('');
    expect(painted()).toBe('#123456');
  });

  it('leaves a buddy window clear, and a first launch alone', () => {
    boot('');
    expect(painted()).toBe('');
    localStorage.setItem('youcoded-boot-canvas', '#123456');
    boot('?mode=buddy-mascot');
    expect(painted()).toBe('');
  });
});
