import fs from 'fs';
import { notePrefsChanged, type PrefRow } from './synced-prefs/bus';
import { skillRows } from './synced-prefs/rows';
import path from 'path';
import os from 'os';
import type { UserSkillConfig, ChipConfig, MetadataOverride, SkillEntry, PackageInfo } from '../shared/types';
import { atomicWriteSync } from './atomic-write';
import { readStoreFile } from './store-file';
import { keptIn } from './synced-prefs/bus';

const CONFIG_PATH = path.join(os.homedir(), '.claude', 'youcoded-skills.json');

// Seeded as favorites so a new user's Appearance panel is populated. Keep in sync with BUILTIN_THEMES
// in theme-context.tsx.
export const DEFAULT_THEME_FAVORITES = ['youcoded', 'youcoded-night', 'light', 'dark', 'midnight', 'creme'];

// A profile with favorites but no `themeFavoritesOffered` record was seeded with exactly these.
const ORIGINAL_BUILTIN_THEMES = ['light', 'dark', 'midnight', 'creme'];

/** Stars each built-in theme this profile was never offered (the panel shows only favorites). The offered
 *  record keeps a later unstar. True when the config changed. */
function offerNewBuiltinThemes(config: UserSkillConfig): boolean {
  const offered = new Set(config.themeFavoritesOffered ?? ORIGINAL_BUILTIN_THEMES);
  const fresh = DEFAULT_THEME_FAVORITES.filter(s => !offered.has(s));
  if (fresh.length === 0 && config.themeFavoritesOffered) return false;
  const favs = new Set(config.themeFavorites ?? []);
  for (const s of fresh) favs.add(s);
  config.themeFavorites = [...favs];
  config.themeFavoritesOffered = [...new Set([...offered, ...DEFAULT_THEME_FAVORITES])];
  return true;
}

const DEFAULT_CHIPS: ChipConfig[] = [
  { skillId: 'journaling-assistant', label: 'Journal', prompt: "let's journal" },
  { skillId: 'claudes-inbox', label: 'Inbox', prompt: 'check my inbox' },
  // Everyday wording for a general audience. Only new configs get these; saved chips are never rewritten.
  { label: 'Summarize', prompt: 'summarize this for me: ' },
  { label: 'Plan my day', prompt: 'help me plan my day' },
  { label: 'Explain this', prompt: 'explain this in simple terms: ' },
  { skillId: 'encyclopedia-librarian', label: 'Briefing', prompt: 'brief me on ' },
  { label: 'Draft Text', prompt: 'help me draft a text to ' },
];

function createDefaultConfig(existingSkillIds: string[]): UserSkillConfig {
  return {
    version: 2,
    favorites: existingSkillIds,
    chips: DEFAULT_CHIPS,
    overrides: {},
    privateSkills: [],
    packages: {},
  };
}

export class SkillConfigStore {
  private config: UserSkillConfig | null = null;
  // Set when the file could not be read (locked, no permission): save() must not overwrite it.
  private readFailed = false;

  load(): UserSkillConfig {
    // After a failed read, retry rather than trust the stand-in defaults.
    if (this.config && !this.readFailed) return this.config;
    this.readFailed = false;
    try {
      const saved = readStoreFile<UserSkillConfig>(CONFIG_PATH); // keeps a copy of a damaged file
      if (!saved) return this.migrate([]);
      this.config = saved;
      if (!this.config.packages) this.config.packages = {}; // absent in older configs
      return this.config;
    } catch (err) {
      // Says nothing about the contents: use defaults in memory and leave the file.
      console.error('[SkillConfigStore] Could not read config, leaving file untouched:', err);
      this.readFailed = true;
      this.config = createDefaultConfig([]);
      return this.config;
    }
  }

  /** First-run migration: create config with all existing skills as favorites */
  migrate(existingSkillIds: string[]): UserSkillConfig {
    this.config = createDefaultConfig(existingSkillIds);
    this.save();
    return this.config;
  }

  private save(): void {
    if (this.readFailed) return; // never overwrite a file we could not read
    // Atomic with a temp name per write: the dev instance and the installed app both write this file.
    atomicWriteSync(CONFIG_PATH, JSON.stringify(this.config, null, 2));
    notePrefsChanged();
  }

  /** These settings as synced-prefs reads and writes them (synced-prefs/rows.ts). */
  syncedRows(): PrefRow[] {
    return keptIn(() => CONFIG_PATH, ...skillRows({
      snapshot: () => { if (!this.configExists()) return null; const c = this.load(); return this.readFailed ? null : c; },
      change: (fn) => { const c = this.load(); if (!this.readFailed && fn(c)) this.save(); },
    }, { chips: DEFAULT_CHIPS, themes: DEFAULT_THEME_FAVORITES }));
  }

  configExists(): boolean {
    return fs.existsSync(CONFIG_PATH);
  }

  getFavorites(): string[] {
    return this.load().favorites;
  }

  setFavorite(id: string, favorited: boolean): void {
    const config = this.load();
    // As in setChips: save() would skip silently and the star would look saved.
    if (this.readFailed) throw new Error('Your settings file could not be read, so your favorite was not saved.');
    const set = new Set(config.favorites);
    if (favorited) set.add(id); else set.delete(id);
    config.favorites = [...set];
    this.save();
  }

  getLists(): Record<string, string[]> {
    return this.load().lists ?? {};
  }

  /** `ids` null removes the list. */
  setList(name: string, ids: string[] | null): Record<string, string[]> {
    const config = this.load();
    const clean = name.trim().slice(0, 40);
    if (!clean || clean === '__proto__') return config.lists ?? {};
    // As in setChips: save() would skip silently and the list would be gone at the next launch.
    if (this.readFailed) throw new Error('Your settings file could not be read, so your list was not saved.');
    const lists = { ...config.lists };
    if (ids === null) delete lists[clean]; else lists[clean] = [...new Set(ids.filter((i) => typeof i === 'string'))];
    config.lists = lists;
    this.save();
    return lists;
  }

  getThemeFavorites(): string[] {
    const config = this.load();
    // Seed only when the key is missing (empty = user unstarred all), and persist at once.
    if (config.themeFavorites === undefined) {
      config.themeFavorites = [...DEFAULT_THEME_FAVORITES];
      config.themeFavoritesOffered = [...DEFAULT_THEME_FAVORITES];
      this.save();
    } else if (offerNewBuiltinThemes(config)) {
      this.save();
    }
    return config.themeFavorites!;
  }

  /** Installed themes already considered for a first star (see starThemesOnce). */
  offeredThemes(): Set<string> {
    this.getThemeFavorites(); // seeds the record
    return new Set(this.load().themeFavoritesOffered ?? []);
  }

  /** Records `seen` as considered and stars `star`. A later un-star sticks. True when something was starred. */
  starThemesOnce(seen: string[], star: string[]): boolean {
    const offered = this.offeredThemes();
    const config = this.load();
    const fresh = star.filter(s => !offered.has(s));
    config.themeFavoritesOffered = [...new Set([...offered, ...seen])];
    config.themeFavorites = [...new Set([...(config.themeFavorites ?? []), ...fresh])];
    this.save();
    return fresh.length > 0;
  }

  setThemeFavorite(slug: string, favorited: boolean): void {
    const config = this.load();
    if (this.readFailed) throw new Error('Your settings file could not be read, so your favorite was not saved.');
    // Offer any new built-in BEFORE applying the change, so unstarring a new
    // built-in on its very first touch is not undone by a later offer.
    if (config.themeFavorites !== undefined) offerNewBuiltinThemes(config);
    else config.themeFavoritesOffered = [...DEFAULT_THEME_FAVORITES];
    const current = config.themeFavorites ?? [...DEFAULT_THEME_FAVORITES];
    const set = new Set(current);
    if (favorited) set.add(slug); else set.delete(slug);
    config.themeFavorites = [...set];
    this.save();
  }

  getChips(): ChipConfig[] {
    return this.load().chips;
  }

  setChips(chips: ChipConfig[]): void {
    const config = this.load();
    // save() skips silently here; the editor would look saved and the chips be gone at the next launch.
    if (this.readFailed) throw new Error('Your settings file could not be read, so your quick chips were not saved.');
    config.chips = chips.slice(0, 10); // max 10 chips
    this.save();
  }

  getOverrides(): Record<string, MetadataOverride> {
    return this.load().overrides;
  }

  getOverride(id: string): MetadataOverride | null {
    return this.load().overrides[id] || null;
  }

  getPrivateSkills(): SkillEntry[] {
    return this.load().privateSkills;
  }

  // A marketplace prompt must keep its MARKETPLACE id (update() looks it up); hand-made ones pass none.
  createPromptSkill(skill: Omit<SkillEntry, 'id'> & { id?: string }): SkillEntry {
    const config = this.load();
    if (config.privateSkills.length >= 100) {
      throw new Error('Maximum of 100 private prompt shortcuts reached');
    }
    const id = skill.id ?? `user:${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const entry: SkillEntry = { ...skill, id };
    config.privateSkills.push(entry);
    this.save();
    return entry;
  }

  /** Overwrite an installed prompt's content in place, keeping its id.
   *  Returns false when no row with that id exists — the caller MUST NOT
   *  report success in that case (see LocalSkillProvider.update). */
  updatePromptSkill(id: string, patch: Partial<SkillEntry>): boolean {
    const config = this.load();
    const idx = config.privateSkills.findIndex(s => s.id === id);
    if (idx < 0) return false;
    config.privateSkills[idx] = { ...config.privateSkills[idx], ...patch, id };
    this.save();
    return true;
  }

  deletePromptSkill(id: string): void {
    const config = this.load();
    config.privateSkills = config.privateSkills.filter(s => s.id !== id);
    // Also remove from favorites and chips
    config.favorites = config.favorites.filter(f => f !== id);
    config.chips = config.chips.filter(c => c.skillId !== id);
    delete config.overrides[id];
    // Drop the package record too, or the Library's "Updates" tab counts a ghost.
    if (config.packages) delete config.packages[id];
    this.save();
  }

  // --- Packages (unified marketplace tracking, replaces installed_plugins) ---

  getPackages(): Record<string, PackageInfo> {
    return this.load().packages || {};
  }

  getPackage(id: string): PackageInfo | null {
    return this.getPackages()[id] || null;
  }

  recordPackageInstall(id: string, pkg: PackageInfo): void {
    const config = this.load();
    if (!config.packages) config.packages = {};
    config.packages[id] = pkg;
    this.save();
  }

  setPackageParts(id: string, parts: string[] | undefined): void {
    const config = this.load();
    const pkg = config.packages?.[id];
    if (!pkg) return;
    if (parts) pkg.parts = parts; else delete pkg.parts;
    this.save();
  }

  // Pass `commit` ONLY when files were actually replaced, or the update badge clears on old code.
  // Omitting it keeps the stored one.
  updatePackageVersion(id: string, newVersion: string, commit?: string, stamps: { tree?: string; filesHash?: string; abilities?: string[] } = {}): void {
    const config = this.load();
    const pkg = config.packages?.[id];
    if (!pkg) return;
    pkg.version = newVersion;
    if (commit) pkg.commit = commit;
    if (stamps.tree) pkg.tree = stamps.tree;
    if (stamps.filesHash) pkg.filesHash = stamps.filesHash;
    if (stamps.abilities) pkg.abilities = stamps.abilities;
    this.save();
  }

  /** Plugin off-switch: mark or clear "turned off as unsafe". Touches nothing else in the record. */
  setPackageTurnedOff(id: string, off: boolean): void {
    const config = this.load();
    const pkg = config.packages?.[id];
    if (!pkg || Boolean(pkg.turnedOff) === off) return;
    if (off) pkg.turnedOff = true; else delete pkg.turnedOff;
    this.save();
  }

  removePackage(id: string): void {
    const config = this.load();
    if (config.packages) {
      delete config.packages[id];
    }
    // Cascade cleanup — remove from favorites, chips, overrides
    config.favorites = config.favorites.filter(f => f !== id);
    config.chips = config.chips.filter(c => c.skillId !== id);
    delete config.overrides[id];
    // Built-in themes cannot be uninstalled, so no seeded default arrives here.
    if (id.startsWith('theme:') && config.themeFavorites) {
      const slug = id.slice('theme:'.length);
      config.themeFavorites = config.themeFavorites.filter(s => s !== slug);
      // A later theme under the same name is new: it gets its first star again.
      config.themeFavoritesOffered = config.themeFavoritesOffered?.filter(s => s !== slug);
    }
    this.save();
  }

  // --- Legacy API (wraps packages for backwards compat with callers) ---

  getInstalledPlugins(): Record<string, any> {
    // Return packages that have a plugin component, shaped like old installed_plugins
    const packages = this.getPackages();
    const result: Record<string, any> = {};
    for (const [id, pkg] of Object.entries(packages)) {
      const pluginComponent = pkg.components.find(c => c.type === 'plugin');
      if (pluginComponent) {
        result[id] = {
          ...pkg,
          installPath: pluginComponent.path,
        };
      }
    }
    return result;
  }

  removePluginInstall(id: string): void {
    this.removePackage(id);
  }
}
