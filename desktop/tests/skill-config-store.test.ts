import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';

// Isolate the store's config path per test via a temp HOME override.
let originalHome: string | undefined;
let originalUserProfile: string | undefined;
let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'youcoded-skill-config-'));
  originalHome = process.env.HOME;
  originalUserProfile = process.env.USERPROFILE;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;  // Windows homedir backing
  vi.resetModules();  // CONFIG_PATH is computed at import time — re-evaluate it under the new HOME
});

afterEach(() => {
  if (originalHome) process.env.HOME = originalHome;
  if (originalUserProfile) process.env.USERPROFILE = originalUserProfile;
  else delete process.env.USERPROFILE;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('SkillConfigStore and a pre-version config', () => {
  it('keeps the favourites and the old plugin list through a later save', async () => {
    const p = path.join(tmpHome, '.claude', 'youcoded-skills.json');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ favorites: ['a'], installed_plugins: { x: { installedAt: 't' } } }));
    const { SkillConfigStore } = await import('../src/main/skill-config-store');
    new SkillConfigStore().setFavorite('b', true);
    const after = JSON.parse(fs.readFileSync(p, 'utf8'));
    expect(after.favorites).toEqual(['a', 'b']);
    expect(after.installed_plugins).toEqual({ x: { installedAt: 't' } });
  });
});

describe('SkillConfigStore theme favorites', () => {
  // Read from the built-in theme files themselves, so a new built-in that is not added
  // to DEFAULT_THEME_FAVORITES fails here — otherwise it is never starred for anyone and
  // the favorites-only Appearance panel never shows it.
  it('seeds every built-in theme the app ships on first read when missing', async () => {
    const dir = path.join(__dirname, '../src/renderer/themes/builtin');
    const shipped = fs.readdirSync(dir).filter(f => f.endsWith('.json'))
      .map(f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).slug as string);
    const { SkillConfigStore } = await import('../src/main/skill-config-store');
    const favs = new SkillConfigStore().getThemeFavorites();
    expect([...favs].sort()).toEqual(shipped.sort());
  });

  it('persists setThemeFavorite across reload', async () => {
    const { SkillConfigStore } = await import('../src/main/skill-config-store');
    const store = new SkillConfigStore();
    store.getThemeFavorites();  // trigger seed
    store.setThemeFavorite('solarized', true);
    store.setThemeFavorite('light', false);

    const store2 = new SkillConfigStore();
    const favs = store2.getThemeFavorites();
    expect(favs).toContain('solarized');
    expect(favs).not.toContain('light');
  });

  it('is idempotent when setting a favorite that already exists', async () => {
    const { SkillConfigStore } = await import('../src/main/skill-config-store');
    const store = new SkillConfigStore();
    store.setThemeFavorite('dark', true);
    store.setThemeFavorite('dark', true);
    const favs = store.getThemeFavorites();
    expect(favs.filter(s => s === 'dark')).toHaveLength(1);
  });

  // A profile seeded before YouCoded / YouCoded Night existed gets them starred once; an older built-in the
  // user unstarred stays unstarred.
  function writeOldProfile(themeFavorites: string[]) {
    const p = path.join(tmpHome, '.claude', 'youcoded-skills.json');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ version: 2, favorites: [], chips: [], overrides: {}, privateSkills: [], packages: {}, themeFavorites }));
  }

  it('stars the new built-ins once on a pre-1.3.1 profile, without restoring unstarred old ones', async () => {
    writeOldProfile(['light', 'creme', 'meadow-mist']);
    const { SkillConfigStore } = await import('../src/main/skill-config-store');
    const favs = new SkillConfigStore().getThemeFavorites();
    expect([...favs].sort()).toEqual(['creme', 'light', 'meadow-mist', 'youcoded', 'youcoded-night']);
  });

  it('does not re-star a new built-in the user unstarred afterwards', async () => {
    writeOldProfile(['light']);
    const { SkillConfigStore } = await import('../src/main/skill-config-store');
    new SkillConfigStore().getThemeFavorites();
    new SkillConfigStore().setThemeFavorite('youcoded-night', false);
    expect(new SkillConfigStore().getThemeFavorites()).not.toContain('youcoded-night');
  });

  it('unstarring a new built-in as the very first action sticks', async () => {
    writeOldProfile(['light']);
    const { SkillConfigStore } = await import('../src/main/skill-config-store');
    new SkillConfigStore().setThemeFavorite('youcoded', false);
    const favs = new SkillConfigStore().getThemeFavorites();
    expect(favs).not.toContain('youcoded');
    expect(favs).toContain('youcoded-night');
  });

  it('setThemeFavorite cold-start seeds defaults before applying the mutation', async () => {
    const { SkillConfigStore } = await import('../src/main/skill-config-store');
    const store = new SkillConfigStore();
    // Call set without ever calling get first
    store.setThemeFavorite('light', false);
    const favs = store.getThemeFavorites();
    // dark/midnight/creme should survive even though getThemeFavorites was never called first
    expect(favs).toContain('dark');
    expect(favs).toContain('midnight');
    expect(favs).toContain('creme');
    expect(favs).not.toContain('light');
  });
});

// A failed read or a corrupt file must never destroy the user's saved config.
describe('SkillConfigStore load failures', () => {
  const configPath = () => path.join(tmpHome, '.claude', 'youcoded-skills.json');
  const mine = { version: 2, favorites: ['mine'], chips: [], overrides: {}, privateSkills: [], packages: {}, themeFavorites: ['light'], themeFavoritesOffered: ['youcoded', 'youcoded-night', 'light', 'dark', 'midnight', 'creme'] };

  it('a transient read error leaves the real file untouched', async () => {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(configPath(), JSON.stringify(mine));
    const realRead = fs.readFileSync;
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((p: any, ...a: any[]) => {
      if (String(p) === configPath()) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return (realRead as any)(p, ...a);
    }) as any);
    const { SkillConfigStore } = await import('../src/main/skill-config-store');
    const store = new SkillConfigStore();
    expect(() => store.setFavorite('x', true)).toThrow(/was not saved/);
    spy.mockRestore();
    expect(JSON.parse(fs.readFileSync(configPath(), 'utf8'))).toEqual(mine);
    expect(store.getFavorites()).toEqual(['mine']); // retried and recovered
  });

  it('keeps every backup of a corrupt file under its own name', async () => {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    const { SkillConfigStore } = await import('../src/main/skill-config-store');
    fs.writeFileSync(configPath(), '{broken one');
    new SkillConfigStore().load();
    await new Promise(r => setTimeout(r, 5));
    fs.writeFileSync(configPath(), '{broken two');
    new SkillConfigStore().load();
    const baks = fs.readdirSync(path.dirname(configPath())).filter(f => f.includes('.damaged-'));
    expect(baks.length).toBe(2);
    expect(baks.map(f => fs.readFileSync(path.join(path.dirname(configPath()), f), 'utf8')).sort()).toEqual(['{broken one', '{broken two']);
  });
});

describe('saving quick chips over a settings file that cannot be read', () => {
  it('a list of your own fails the same way', async () => {
    const p = path.join(tmpHome, '.claude', 'youcoded-skills.json');
    fs.mkdirSync(p, { recursive: true });
    const { SkillConfigStore } = await import('../src/main/skill-config-store');
    expect(() => new SkillConfigStore().setList('Mine', ['a'])).toThrow(/could not be read/);
    fs.rmdirSync(p);
  });
  it('fails instead of looking saved', async () => {
    // A folder where the file should be: reading it fails, and nothing may be written over it.
    const p = path.join(tmpHome, '.claude', 'youcoded-skills.json');
    fs.mkdirSync(p, { recursive: true });
    const { SkillConfigStore } = await import('../src/main/skill-config-store');
    const store = new SkillConfigStore();
    expect(() => store.setChips([{ label: 'Mine', prompt: 'do it' }])).toThrow(/could not be read/);
    // Once it can be read again, the same store saves.
    fs.rmdirSync(p);
    store.setChips([{ label: 'Mine', prompt: 'do it' }]);
    expect(JSON.parse(fs.readFileSync(p, 'utf8')).chips).toEqual([{ label: 'Mine', prompt: 'do it' }]);
  });
});

describe('SkillConfigStore stars while the settings file cannot be read', () => {
  it.each(['setFavorite', 'setThemeFavorite'] as const)('%s refuses instead of looking saved', async (method) => {
    const p = path.join(tmpHome, '.claude', 'youcoded-skills.json');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ version: 2, favorites: ['a'] }));
    const realRead = fs.readFileSync;
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((f: any, ...a: any[]) => {
      if (String(f) === p) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return (realRead as any)(f, ...a);
    }) as any);
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { SkillConfigStore } = await import('../src/main/skill-config-store');
    expect(() => new SkillConfigStore()[method]('b', true)).toThrow(/was not saved/);
    spy.mockRestore(); quiet.mockRestore();
    expect(JSON.parse(fs.readFileSync(p, 'utf8')).favorites).toEqual(['a']);
  });
});
