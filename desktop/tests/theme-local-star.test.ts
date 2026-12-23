// A theme built on this computer is starred the first time it appears, so it does not vanish from
// Appearance (which lists starred themes) as soon as you switch away from it.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));

let originalHome: string | undefined;
let originalUserProfile: string | undefined;
let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'youcoded-local-theme-'));
  originalHome = process.env.HOME;
  originalUserProfile = process.env.USERPROFILE;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  vi.resetModules();
});
afterEach(() => {
  if (originalHome) process.env.HOME = originalHome;
  if (originalUserProfile) process.env.USERPROFILE = originalUserProfile;
  else delete process.env.USERPROFILE;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function theme(slug: string, manifest: object | string) {
  const dir = path.join(tmpHome, '.claude', 'wecoded-themes', slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
}

async function app() {
  const { SkillConfigStore } = await import('../src/main/skill-config-store');
  const { appearanceChannels, bindAppearance } = await import('../src/main/ipc/appearance');
  const store = new SkillConfigStore();
  bindAppearance(store);
  const list = appearanceChannels.find((c) => c.name === 'theme:list')!;
  return { store, list: () => (list.handler as () => Promise<string[]>)() };
}

describe('a theme built here', () => {
  it('is starred when first seen, and stays un-starred once you say so', async () => {
    theme('sage', { slug: 'sage' });
    const { store, list } = await app();
    expect(await list()).toEqual(['sage']);
    expect(store.getThemeFavorites()).toContain('sage');
    store.setThemeFavorite('sage', false);
    await list();
    expect(store.getThemeFavorites()).not.toContain('sage');
  });

  it('leaves downloaded themes and the builder preview alone', async () => {
    theme('from-store', { slug: 'from-store', source: 'community' });
    theme('_preview', { slug: '_preview' });
    const { store, list } = await app();
    await list();
    expect(store.getThemeFavorites()).not.toContain('from-store');
    expect(store.getThemeFavorites()).not.toContain('_preview');
  });

  it('a manifest still being written is looked at again', async () => {
    theme('half', '{"slug":');
    const { store, list } = await app();
    await list();
    theme('half', { slug: 'half' });
    await list();
    expect(store.getThemeFavorites()).toContain('half');
  });
});
