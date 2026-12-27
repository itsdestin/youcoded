// @vitest-environment jsdom
// A setting that arrives from another device shows at once: main says which rows it wrote, through one notice, and each row has a screen that re-reads it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerPrefRows, resetPrefRowsForTests } from '../src/main/synced-prefs/bus';
import { startPrefsSync, type PrefsMesh } from '../src/main/synced-prefs/engine';
import { SYNCED_ROWS, type SyncedRow } from '../src/shared/synced-rows';
import { useSettingsArrived } from '../src/renderer/state/settings-arrived';

/** Who re-reads each row. null = no screen holds it: it is read from its store each time it is used. */
const READERS: Record<SyncedRow, string | null> = {
  theme: 'state/theme-context.tsx', themeCycle: 'state/theme-context.tsx', lookOverrides: 'state/theme-context.tsx', pagesSeeThrough: 'state/theme-context.tsx',
  themeSync: 'state/theme-context.tsx', showTimestamps: 'state/theme-context.tsx', showTurnMetadata: 'state/theme-context.tsx', showDeletedArtifacts: 'state/theme-context.tsx',
  contextDisplay: 'state/theme-context.tsx', statusbarWidgets: 'state/theme-context.tsx', closePromptOff: 'state/theme-context.tsx', showHiddenFiles: 'state/theme-context.tsx',
  fileView: 'state/theme-context.tsx', modelFavorites: 'state/theme-context.tsx', hiddenMakers: 'state/theme-context.tsx',
  quickChips: 'state/skill-context.tsx', promptShortcuts: 'state/skill-context.tsx', starredSkills: 'state/skill-context.tsx',
  starredThemes: 'state/marketplace-context.tsx', ownLists: 'state/lists-store.ts', voiceWords: 'components/voice/VoiceVocabulary.tsx',
  chatNaming: 'components/assistant-settings/SessionNaming.tsx', gameFavourites: null, appearOffline: 'hooks/usePresence.ts', defaultModel: 'hooks/useSessionDefaults.ts',
  readAloudSpeed: 'components/assistant-settings/ReadAloudVoice.tsx', pinnedPages: 'components/pages/use-pages.ts', pageChats: 'components/pages/use-page-assistant.ts',
};

afterEach(() => { cleanup(); resetPrefRowsForTests(); });

describe('every row of the synced-settings table', () => {
  it('is in the list the screens use', () => {
    const rows = fs.readFileSync(path.join(__dirname, '../src/main/synced-prefs/rows.ts'), 'utf8');
    const named = [...rows.matchAll(/(?:name: |one\(file, |many\(file, |idSet\()'(\w+)'/g)].map((m) => m[1]);
    expect([...new Set([...named, 'theme', 'themeSync'])].sort()).toEqual([...SYNCED_ROWS].sort());
  });

  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arrived-')); });

  it('is named in the notice when its value arrives', async () => {
    const log = new Map<string, string>();
    const held: Record<string, unknown> = {};
    const arrived: string[] = [];
    for (const name of SYNCED_ROWS) {
      log.set(`rec:pref:${name}:_`, name === 'themeSync' ? 'true' : '"from afar"');
      registerPrefRows({ name, read: async () => (name in held ? { _: held[name] } : {}), apply: async (c) => { held[name] = c._; } });
    }
    const mesh: PrefsMesh = {
      settingsOf: async (k) => ({ pref: log.get(k) }), settingTimesOf: async () => ({ pref: 5 }), setSetting: async () => false,
      recordSettings: async () => [...log.keys()].map((key) => ({ key })), onRecordChange: () => () => {},
    };
    const sync = startPrefsSync(mesh, { stateFile: path.join(dir, 's.json'), replacedFile: path.join(dir, 'r.json'), quietMs: 60_000, onArrived: (r) => arrived.push(...r) });
    await sync.now();
    for (const name of SYNCED_ROWS) expect(arrived, name).toContain(name);
    const count = arrived.length;
    await sync.now();
    expect(arrived.length, 'nothing new, no notice').toBe(count);
    sync.stop();
  });

  it('reaches its screen, and only that screen', () => {
    for (const name of SYNCED_ROWS) {
      const file = READERS[name];
      if (file) {
        const code = fs.readFileSync(path.join(__dirname, '../src/renderer', file), 'utf8');
        expect(code, `${name} in ${file}`).toMatch(new RegExp(`(useSettingsArrived|onSettingsArrived|APPEARANCE_ROWS = )[\\s\\S]{0,900}'${name}'`));
      }
      const subs = new Set<(rows?: string[] | null) => void>();
      const poke = (rows?: string[] | null) => { for (const cb of subs) cb(rows); };
      (window as any).claude = { mesh: { onSettingsArrived: (cb: typeof poke) => { subs.add(cb); return () => subs.delete(cb); } } };
      const heard = vi.fn(); const other = vi.fn();
      const Screen = () => { useSettingsArrived([name], heard); useSettingsArrived(SYNCED_ROWS.filter((r) => r !== name), other); return null; };
      const view = render(<Screen />);
      poke([name]);
      expect([heard.mock.calls.length, other.mock.calls.length], name).toEqual([1, 0]);
      poke(null); // a screen that is only poked takes it that everything may have arrived
      expect(heard.mock.calls.length, name).toBe(2);
      view.unmount();
    }
  });
});
