// rows.ts — the SYNCED_PREFS table: every everyday setting that is the same on all a person's devices, and how to read and write each.
// Untouched defaults read as nothing. What a row cannot accept is dropped, so another device can never put junk into a store here.
//
// Waiting, on purpose: "own assistants" (~/.youcoded/assistants/) until the release's Assistant Environments is in.
// Waiting for an answer: "always allow" and Claude's project notes.
// Per device, on purpose: keyboard shortcuts, the picture/video maker, reduced effects and power saving, window and panel sizes, volume and sound files, computer alerts,
// sign-ins and keys, saved folders, the browser's choices, the update channel, default Skip permissions.
import type { PrefRow } from './bus';
import { THEME_SWITCH_ROW } from './engine';
import type { ChipConfig, SkillEntry, UserSkillConfig } from '../../shared/types';

const isText = (v: unknown, max = 200): v is string => typeof v === 'string' && v.length <= max;
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const texts = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 500 && v.every((x) => isText(x));
const SAFE_KEY = (k: string): boolean => k !== '__proto__' && k !== 'constructor' && k !== 'prototype';

// ---- the appearance file (~/.claude/youcoded-appearance.json): the screen saves these there; an absent key is an untouched one ----
export interface AppearanceFile {
  read(): Promise<Record<string, unknown> | null>;
  /** Merge these keys and tell every window. */
  write(patch: Record<string, unknown>): Promise<void>;
}

const one = (file: AppearanceFile, name: string, ok: (v: unknown) => boolean, gate?: 'theme'): PrefRow => ({
  name, ...(gate ? { gate } : {}),
  read: async () => { const all = await file.read(); return all && (all[name] === undefined ? {} : { _: all[name] }); },
  apply: async (c) => { if (c._ !== undefined && ok(c._)) await file.write({ [name]: c._ }); },
});
/** A list of ids kept as one array, synced id by id. */
const many = (file: AppearanceFile, name: string): PrefRow => ({
  name,
  read: async () => { const all = await file.read(); return all && Object.fromEntries((texts(all[name]) ? all[name] as string[] : []).map((id) => [id, true])); },
  apply: async (c) => {
    const all = await file.read(); if (!all) return;
    const have = new Set(texts(all[name]) ? all[name] as string[] : []);
    for (const [id, v] of Object.entries(c)) if (v === undefined) have.delete(id); else if (v === true && isText(id)) have.add(id);
    await file.write({ [name]: [...have] });
  },
});

export function appearanceRows(file: AppearanceFile, themeInstalled: (slug: string) => Promise<boolean>): PrefRow[] {
  const theme = one(file, 'theme', (v) => isText(v), 'theme');
  return [
    // never a theme that is not here whole: it is tried again when its files arrive
    { ...theme, apply: async (c) => { if (isText(c._) && await themeInstalled(c._)) await file.write({ theme: c._ }); } },
    one(file, 'themeCycle', texts, 'theme'),
    one(file, 'lookOverrides', isObj, 'theme'),
    one(file, 'pagesSeeThrough', isBool, 'theme'),
    one(file, THEME_SWITCH_ROW, isBool),
    one(file, 'showTimestamps', isBool),
    one(file, 'showTurnMetadata', isBool),
    one(file, 'showDeletedArtifacts', isBool),
    one(file, 'contextDisplay', (v) => v === 'percent' || v === 'tokens'),
    one(file, 'statusbarWidgets', texts),
    one(file, 'closePromptOff', isBool),
    one(file, 'showHiddenFiles', isBool),
    one(file, 'fileView', (v) => v === 'grid' || v === 'list'),
    many(file, 'modelFavorites'),
    many(file, 'hiddenMakers'),
  ];
}

// ---- ~/.claude/youcoded-skills.json ----
export interface SkillsFile {
  /** null = no file yet (nothing touched) or unreadable. */
  snapshot(): UserSkillConfig | null;
  /** Change the config; saved only when `fn` says something changed. */
  change(fn: (c: UserSkillConfig) => boolean): void;
}

const chipId = (c: ChipConfig): string => c.skillId ?? c.label;
function readChip(v: unknown, id: string): ChipConfig | null {
  if (!isObj(v) || !isText(v.label) || !isText(v.prompt, 8000)) return null;
  const chip: ChipConfig = { label: v.label, prompt: v.prompt, ...(isText(v.skillId) ? { skillId: v.skillId } : {}), ...(v.hidden === true ? { hidden: true } : {}) };
  return chipId(chip) === id ? chip : null;
}
/** The text fields of a person's own prompt shortcut; nothing else travels. */
const SHORTCUT_TEXT = ['displayName', 'description', 'category', 'prompt', 'source', 'visibility', 'installedAt', 'updatedAt', 'author'] as const;
function readShortcut(v: unknown, id: string): SkillEntry | null {
  if (!isObj(v) || v.id !== id || v.type !== 'prompt' || !isText(v.displayName) || !isText(v.prompt, 30_000)) return null;
  const out: Record<string, unknown> = { id, type: 'prompt' };
  for (const k of SHORTCUT_TEXT) if (isText(v[k], 30_000)) out[k] = v[k];
  return out as unknown as SkillEntry;
}

/** `_order` is the row order, on its own, so moving one chip does not rewrite the rest. */
const ORDER = '_order';
export function skillRows(file: SkillsFile, defaults: { chips: ChipConfig[]; themes: readonly string[] }): PrefRow[] {
  const chipItems = (chips: ChipConfig[]): Record<string, unknown> => (chips.length === 0 ? {} : { ...Object.fromEntries(chips.map((c) => [chipId(c), c])), [ORDER]: chips.map(chipId) });
  const idSet = (name: string, pick: (c: UserSkillConfig) => string[] | undefined, put: (c: UserSkillConfig, v: string[]) => void, byDefault?: readonly string[]): PrefRow => ({
    name,
    ...(byDefault ? { defaults: Object.fromEntries(byDefault.map((i) => [i, true])) } : {}),
    read: async () => Object.fromEntries((pick(file.snapshot() ?? ({} as UserSkillConfig)) ?? []).map((i) => [i, true])),
    apply: async (changes) => file.change((c) => {
      const have = new Set(pick(c) ?? []); const before = [...have].join('\n');
      for (const [id, v] of Object.entries(changes)) if (v === undefined) have.delete(id); else if (v === true && isText(id)) have.add(id);
      put(c, [...have]);
      return [...have].join('\n') !== before;
    }),
  });
  return [
    {
      name: 'quickChips',
      defaults: chipItems(defaults.chips),
      read: async () => chipItems(file.snapshot()?.chips ?? []),
      apply: async (changes) => file.change((c) => {
        const before = JSON.stringify(c.chips);
        const byId = new Map(c.chips.map((x) => [chipId(x), x]));
        let order = c.chips.map(chipId);
        for (const [id, v] of Object.entries(changes)) {
          if (id === ORDER) continue;
          if (v === undefined) byId.delete(id); else { const chip = readChip(v, id); if (chip) byId.set(id, chip); }
        }
        if (texts(changes[ORDER])) order = changes[ORDER] as string[];
        // The app holds ten. What is here stays; newcomers only fill free places (the rest live on the other devices), so
        // another device's order can never push one of this device's chips out, which would later read as removed.
        const mine = before ? (JSON.parse(before) as ChipConfig[]).map(chipId).filter((id) => byId.has(id)) : [];
        const room = [...mine, ...[...new Set([...order, ...byId.keys()])].filter((id) => byId.has(id) && !mine.includes(id))].slice(0, 10);
        const held = new Set(room);
        c.chips = [...new Set([...order, ...room])].filter((id) => held.has(id)).map((id) => byId.get(id)!);
        return JSON.stringify(c.chips) !== before;
      }),
    },
    {
      name: 'promptShortcuts',
      read: async () => Object.fromEntries((file.snapshot()?.privateSkills ?? []).filter((s) => s.type === 'prompt').map((s) => [s.id, readShortcut(s, s.id) ?? undefined])),
      apply: async (changes) => file.change((c) => {
        const before = JSON.stringify(c.privateSkills);
        for (const [id, v] of Object.entries(changes)) {
          const at = c.privateSkills.findIndex((s) => s.id === id);
          if (v === undefined) { if (at >= 0) c.privateSkills.splice(at, 1); continue; }
          const next = readShortcut(v, id); if (!next) continue;
          if (at >= 0) c.privateSkills[at] = next; else if (c.privateSkills.length < 100) c.privateSkills.push(next);
        }
        return JSON.stringify(c.privateSkills) !== before;
      }),
    },
    idSet('starredSkills', (c) => c.favorites, (c, v) => { c.favorites = v; }),
    idSet('starredThemes', (c) => c.themeFavorites, (c, v) => { c.themeFavorites = v; }, defaults.themes),
    {
      name: 'ownLists',
      read: async () => ({ ...(file.snapshot()?.lists ?? {}) }),
      apply: async (changes) => file.change((c) => {
        const before = JSON.stringify(c.lists ?? {}); const lists = { ...c.lists };
        for (const [name, v] of Object.entries(changes)) {
          if (!SAFE_KEY(name) || name.length > 40) continue;
          if (v === undefined) delete lists[name]; else if (texts(v)) lists[name] = v;
        }
        c.lists = lists;
        return JSON.stringify(lists) !== before;
      }),
    },
  ];
}

// ---- the smaller stores ----
export function vocabularyRow(store: { read(): Promise<string[]>; save(v: unknown): Promise<void> }): PrefRow {
  return {
    name: 'voiceWords',
    read: async () => { try { return Object.fromEntries((await store.read()).map((p) => [p, true])); } catch { return null; /* benign: a damaged file is left alone */ } },
    apply: async (c) => {
      const have = new Set(await store.read());
      for (const [p, v] of Object.entries(c)) if (v === undefined) have.delete(p); else if (v === true) have.add(p);
      try { await store.save([...have]); } catch { /* benign: over the list's own limit; the words stay on the other devices */ }
    },
  };
}

/** Only the mode: the naming model is a sign-in of one computer. */
export function namingRow(settings: { read(): { mode: string; model: unknown }; update(v: unknown): Promise<unknown> }): PrefRow {
  return {
    name: 'chatNaming',
    defaults: { _: 'basic' },
    read: async () => ({ _: settings.read().mode }),
    apply: async (c) => { if (c._ === 'off' || c._ === 'basic' || c._ === 'ai') { await settings.update({ mode: c._, model: settings.read().model }); } },
  };
}

export function gameRows(prefs: { getFavorites(): unknown[]; setFavorites(v: unknown[]): boolean; getIncognito(): boolean; setIncognito(v: boolean): boolean }): PrefRow[] {
  return [
    {
      name: 'gameFavourites',
      read: async () => Object.fromEntries(prefs.getFavorites().filter((x): x is string => isText(x)).map((x) => [x, true])),
      apply: async (c) => {
        const have = new Set(prefs.getFavorites());
        for (const [id, v] of Object.entries(c)) if (v === undefined) have.delete(id); else if (v === true && isText(id)) have.add(id);
        prefs.setFavorites([...have]);
      },
    },
    {
      name: 'appearOffline',
      defaults: { _: false },
      read: async () => ({ _: prefs.getIncognito() === true }),
      apply: async (c) => { if (isBool(c._)) prefs.setIncognito(c._); },
    },
  ];
}

/** The model new chats start with. A device that cannot use it starts on another and leaves the choice alone (NewSessionForm), and one
 *  that clears it (setup, remember-setup-choice.ts) clears only its own. */
export function defaultModelRow(store: { read(): Promise<Record<string, unknown> | null>; write(patch: Record<string, unknown>): Promise<unknown> }): PrefRow {
  const choice = (v: unknown): Record<string, unknown> | null => {
    if (!isObj(v)) return null;
    switch (v.runtime) {
      case 'claude': return isText(v.alias, 80) ? { runtime: 'claude', alias: v.alias } : null;
      case 'antigravity': return v.modelId === undefined ? { runtime: 'antigravity' } : isText(v.modelId) ? { runtime: 'antigravity', modelId: v.modelId } : null;
      case 'native': return isText(v.providerId) && isText(v.modelId) ? { runtime: 'native', providerId: v.providerId, modelId: v.modelId } : null;
      default: return null;
    }
  };
  const read = (v: unknown): Record<string, unknown> | null => {
    if (!isObj(v)) return null;
    const startModel = choice(v.startModel);
    if (!startModel) return null;
    const label = v.startModelLabel;
    return { startModel, ...(isObj(label) && isText(label.provider) && isText(label.model) ? { startModelLabel: { provider: label.provider, model: label.model } } : {}), ...(isText(v.model, 80) ? { model: v.model } : {}) };
  };
  return {
    name: 'defaultModel',
    noRemoval: true,
    read: async () => { const saved = await store.read(); if (!saved) return null; const v = read(saved); return v ? { _: v } : {}; },
    apply: async (c) => { const v = read(c._); if (v) await store.write(v); },
  };
}

/** Only the talking speed: which voice or maker reads can cost money or be missing on another device. */
export function readAloudSpeedRow(prefs: { get(): Promise<{ readAloud: { speed: number } }>; update(patch: { readAloud: { speed: number } }): Promise<unknown> }, standard: number): PrefRow {
  return {
    name: 'readAloudSpeed',
    defaults: { _: standard },
    read: async () => ({ _: (await prefs.get()).readAloud.speed }),
    apply: async (c) => { if (typeof c._ === 'number' && Number.isFinite(c._)) await prefs.update({ readAloud: { speed: c._ } }); },
  };
}

export function pinsRow(pages: { pinnedIds(): Promise<string[]>; applyPins(changes: Record<string, boolean>): Promise<void> }): PrefRow {
  return {
    name: 'pinnedPages',
    read: async () => Object.fromEntries((await pages.pinnedIds()).map((id) => [id, true])),
    apply: async (c) => pages.applyPins(Object.fromEntries(Object.entries(c).filter(([id]) => isText(id)).map(([id, v]) => [id, v === true]))),
  };
}

export interface SyncedPageChat { pageId: string; provider: string; cwd: string; startedAt: number }
export function pageChatsRow(store: { saved(): Promise<Record<string, SyncedPageChat>>; applySaved(changes: Record<string, SyncedPageChat | undefined>): Promise<void> }): PrefRow {
  return {
    name: 'pageChats',
    read: async () => store.saved(),
    apply: async (c) => {
      const out: Record<string, SyncedPageChat | undefined> = {};
      for (const [id, v] of Object.entries(c)) {
        if (v === undefined) out[id] = undefined;
        else if (isObj(v) && isText(v.pageId) && isText(v.provider, 40) && isText(v.cwd, 4096) && typeof v.startedAt === 'number') out[id] = { pageId: v.pageId, provider: v.provider, cwd: v.cwd, startedAt: v.startedAt };
      }
      await store.applySaved(out);
    },
  };
}
