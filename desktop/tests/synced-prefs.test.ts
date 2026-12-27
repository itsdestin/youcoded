// The everyday settings, the same on every device (main/synced-prefs): two devices over one fake Mesh.
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerPrefRows, resetPrefRowsForTests, notePrefsChanged, type PrefRow } from '../src/main/synced-prefs/bus';
import { startPrefsSync, type PrefsMesh, type PrefsSync } from '../src/main/synced-prefs/engine';
import { skillRows, appearanceRows, defaultModelRow } from '../src/main/synced-prefs/rows';
import type { UserSkillConfig } from '../src/shared/types';

/** The Mesh's records as both devices see them: the later time wins, a tie goes to the later write. */
function fakeMesh() {
  const log = new Map<string, { value: string; at: number }>();
  let writes = 0;
  const device = (first: boolean): PrefsMesh => ({
    settingsOf: async (k) => (log.has(k) ? { pref: log.get(k)!.value } : {}),
    settingTimesOf: async (k): Promise<Record<string, number>> => (log.has(k) ? { pref: log.get(k)!.at } : {}),
    setSetting: async (k, _f, value, at = Date.now()) => {
      const cur = log.get(k);
      if (cur?.value === value) return false;
      writes++;
      if (!cur || at >= cur.at) log.set(k, { value, at });
      return true;
    },
    recordSettings: async () => [...log.keys()].map((key) => ({ key })),
    onRecordChange: () => () => {},
    isFirstDeviceOfSet: () => first,
  });
  return { log, device, writes: () => writes };
}

const themeDefaults = ['youcoded', 'light'];
const chipDefaults = [{ label: 'Summarize', prompt: 's' }];
function device(chips: Array<{ label: string; prompt: string }> = chipDefaults) {
  const skills = { version: 2, favorites: [], chips: structuredClone(chips), overrides: {}, privateSkills: [], themeFavorites: [...themeDefaults] } as unknown as UserSkillConfig;
  const appearance: Record<string, unknown> = {};
  const rows: PrefRow[] = [
    ...appearanceRows({ read: async () => ({ ...appearance }), write: async (p) => { Object.assign(appearance, p); } }, async (slug) => slug !== 'not-here'),
    ...skillRows({ snapshot: () => structuredClone(skills), change: (fn) => { fn(skills); } }, { chips: chipDefaults, themes: themeDefaults }),
  ];
  return { skills, appearance, rows };
}

describe('everyday settings sync', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prefs-')); });

  const mesh = fakeMesh();
  let shared = mesh;
  beforeEach(() => { shared = fakeMesh(); });

  /** One device's turn: its rows are the registered ones while it syncs. */
  async function turn(d: ReturnType<typeof device>, name: 'a' | 'b'): Promise<void> {
    resetPrefRowsForTests(); registerPrefRows(...d.rows);
    const sync: PrefsSync = startPrefsSync(shared.device(name === 'a'), { stateFile: path.join(dir, `${name}.json`), replacedFile: path.join(dir, `${name}-replaced.json`), quietMs: 60_000 });
    await sync.now();
    sync.stop();
  }

  it('sends nothing for settings nobody touched', async () => {
    await turn(device(), 'a');
    expect(shared.writes()).toBe(0);
  });

  it('combines lists on first pairing; the device already in the set wins a single value, and the other is kept in a file', async () => {
    const a = device([{ label: 'A', prompt: 'a' }]); const b = device([{ label: 'B', prompt: 'b' }]);
    a.appearance.contextDisplay = 'tokens'; b.appearance.contextDisplay = 'percent';
    await turn(a, 'a'); await turn(b, 'b'); await turn(a, 'a'); await turn(b, 'b');
    for (const d of [a, b]) expect(d.skills.chips.map((c) => c.label).sort()).toEqual(['A', 'B']);
    expect([a.appearance.contextDisplay, b.appearance.contextDisplay]).toEqual(['tokens', 'tokens']);
    expect(fs.readFileSync(path.join(dir, 'b-replaced.json'), 'utf8')).toContain('percent');
  });

  it('carries a later change and a removal, and settles with nothing more to send', async () => {
    const a = device([{ label: 'A', prompt: 'a' }, { label: 'B', prompt: 'b' }]); const b = device();
    a.appearance.showTimestamps = false;
    await turn(a, 'a'); await turn(b, 'b');
    expect(b.appearance.showTimestamps).toBe(false);
    b.skills.chips = b.skills.chips.filter((c) => c.label !== 'A');
    b.appearance.showTimestamps = true;
    await turn(b, 'b'); await turn(a, 'a');
    expect(a.skills.chips.map((c) => c.label)).not.toContain('A');
    expect(a.appearance.showTimestamps).toBe(true);
    await turn(b, 'b'); await turn(a, 'a');
    const settled = shared.writes();
    await turn(b, 'b'); await turn(a, 'a');
    expect(shared.writes()).toBe(settled);
  });

  it('keeps what one device cannot hold: an eleventh chip stays in the set and is never removed by it', async () => {
    const ten = (p: string) => Array.from({ length: 8 }, (_, i) => ({ label: `${p}${i}`, prompt: p }));
    const a = device(ten('a')); const b = device(ten('b'));
    await turn(a, 'a'); await turn(b, 'b'); await turn(a, 'a'); await turn(b, 'b'); await turn(a, 'a');
    expect(a.skills.chips).toHaveLength(10);
    const live = [...shared.log].filter(([k, v]) => k.startsWith('rec:pref:quickChips:') && !k.endsWith('_order') && v.value !== '');
    expect(live).toHaveLength(16);
  });

  it('moves the theme only while the switch is on, from the device that switched it on, and never to a theme that is not there', async () => {
    const a = device(); const b = device();
    a.appearance.theme = 'light'; b.appearance.theme = 'midnight';
    await turn(a, 'a'); await turn(b, 'b');
    expect(b.appearance.theme).toBe('midnight');
    // switched on at b: its look is the one that goes everywhere
    b.appearance.themeSync = true;
    await turn(b, 'b'); await turn(a, 'a');
    expect(a.appearance.theme).toBe('midnight');
    a.appearance.theme = 'not-here';
    await turn(a, 'a'); await turn(b, 'b');
    expect(b.appearance.theme).toBe('midnight');
  });

  it('says when theme sync is on, once, and again only when it changes', async () => {
    const a = device(); const told: boolean[] = [];
    resetPrefRowsForTests(); registerPrefRows(...a.rows);
    const sync = startPrefsSync(shared.device(true), { stateFile: path.join(dir, 'a.json'), replacedFile: path.join(dir, 'r.json'), quietMs: 60_000, onThemeSwitch: async (on) => { told.push(on); return true; } });
    await sync.now(); expect(told).toEqual([]);
    a.appearance.themeSync = true; await sync.now(); await sync.now();
    a.appearance.themeSync = false; await sync.now();
    sync.stop();
    expect(told).toEqual([true, false]);
  });

  it('carries the default model, and a device that clears its own keeps the others\' choice', async () => {
    const file = (start: Record<string, unknown>) => ({ start, row: defaultModelRow({ read: async () => ({ ...start }), write: async (p) => { Object.assign(start, p); } }) });
    const pick = { runtime: 'native', providerId: 'openrouter', modelId: 'm' };
    const a = file({ startModel: pick }); const b = file({ model: 'sonnet' });
    const go = (d: ReturnType<typeof file>, n: 'a' | 'b') => turn({ rows: [d.row] } as unknown as ReturnType<typeof device>, n);
    await go(a, 'a'); await go(b, 'b');
    expect(b.start.startModel).toEqual(pick);
    b.start.startModel = null;
    await go(b, 'b'); await go(a, 'a'); await go(b, 'b');
    expect(a.start.startModel).toEqual(pick);
    expect(b.start.startModel).toBeNull();
  });
});

describe('theme sync as a whole', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'theme-')); });

  it('a theme whose files are still on their way is applied when they arrive, and the old one is never sent back', async () => {
    const mesh = fakeMesh();
    const here = new Set(['light', 'midnight']);
    const make = (first: boolean) => {
      const appearance: Record<string, unknown> = { theme: first ? 'light' : 'midnight' };
      const rows = appearanceRows({ read: async () => ({ ...appearance }), write: async (p) => { Object.assign(appearance, p); } }, async (slug) => first || here.has(slug));
      return { appearance, rows };
    };
    const a = make(true); const b = make(false);
    const told: string[][] = [];
    const turn = async (d: typeof a, name: 'a' | 'b') => {
      resetPrefRowsForTests(); registerPrefRows(...d.rows);
      const sync = startPrefsSync(mesh.device(name === 'a'), { stateFile: path.join(dir, `${name}.json`), replacedFile: path.join(dir, `${name}-r.json`), quietMs: 60_000, onArrived: (r) => told.push(r) });
      // as a change in the themes folder or a setting does: note it, then pass
      notePrefsChanged();
      await sync.now();
      sync.stop();
    };
    await turn(a, 'a'); await turn(b, 'b');
    a.appearance.themeSync = true;
    a.appearance.theme = 'my-own';
    await turn(a, 'a');
    told.length = 0;
    await turn(b, 'b'); await turn(b, 'b'); await turn(a, 'a');
    expect([a.appearance.theme, b.appearance.theme]).toEqual(['my-own', 'midnight']);
    expect(told.flat()).toContain('themeSync');
    expect(told.flat()).not.toContain('theme');
    here.add('my-own');
    await turn(b, 'b'); await turn(a, 'a');
    expect([a.appearance.theme, b.appearance.theme]).toEqual(['my-own', 'my-own']);
    expect(told.flat()).toContain('theme');
  });
});
