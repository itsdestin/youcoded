import { createContext, useContext, useState, useEffect, useCallback, useMemo, ReactNode } from 'react';
import { pagesOffered } from '../components/pages/pages-offered';

import type { SkillEntry, ChipConfig, CommandEntry } from '../../shared/types';
import { useOnRemoteReconnect } from '../hooks/useOnRemoteReconnect';
import { plainMessage } from '../utils/ipc-error';

/** The bundled plugin behind /page-builder (shared/bundled-plugins.ts). */
const PAGES_PLUGIN_ID = 'wecoded-pages-plugin';

interface SkillState {
  installed: SkillEntry[];
  favorites: string[];
  chips: ChipConfig[];
  /** Why the last load of installed skills failed: `installed` is [] both when empty and failed. */
  loadError: string | null;
  /** True until the first load or retry settles. */
  loading: boolean;
}

interface SkillActions {
  refreshInstalled: () => Promise<void>;
  /** What Retry behind `loadError` calls. */
  retryLoad: () => void;
  setFavorite: (id: string, favorited: boolean) => Promise<void>;
  setChips: (chips: ChipConfig[]) => Promise<void>;
  publish: (id: string) => Promise<{ prUrl: string }>;
}

interface SkillContextValue extends SkillState, SkillActions {
  /** The drawer's skills; curated defaults seed the favorites once (SEEDED_KEY). */
  drawerSkills: SkillEntry[];
  /** Slash commands for the CommandDrawer — shown only in search mode. */
  drawerCommands: CommandEntry[];
  /** Re-ask the backend for the slash-command list (project/user commands change). */
  refreshCommands: () => void;
}

// Curated defaults already seeded into favorites: never re-seeded, so unfavoriting sticks.
const SEEDED_KEY = 'youcoded-seeded-favorites';

const SkillContext = createContext<SkillContextValue | null>(null);

export function SkillProvider({ children }: { children: ReactNode }) {
  const [installed, setInstalled] = useState<SkillEntry[]>([]);
  const [favorites, setFavorites] = useState<string[]>([]);
  const [chips, setChipsState] = useState<ChipConfig[]>([]);
  const [drawerCommands, setDrawerCommands] = useState<CommandEntry[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // Commands load separately: not every server offers them, and the drawer works without.
  const loadCommands = useCallback(() => {
    const api = (window as any).claude?.commands;
    if (!api?.list) return;
    api.list()
      .then((list: CommandEntry[]) => setDrawerCommands(list ?? []))
      .catch(() => { /* non-fatal — drawer works without commands */ });
  }, []);
  useEffect(() => { loadCommands(); }, [loadCommands]);

  // Load initial state.
  // The failure is kept, or one failed call reads as "No skills installed yet".
  const load = useCallback(() => {
    Promise.all([
      window.claude.skills.list(),
      window.claude.skills.getFavorites(),
      window.claude.skills.getChips(),
      window.claude.skills.getCuratedDefaults(),
    ]).then(async ([inst, favs, ch, defaults]) => {
      setInstalled(inst ?? []);
      setChipsState(ch ?? []);
      setLoadError(null);

      // First-run seeding, so the drawer is not empty out of the box.
      const curated = defaults ?? [];
      const currentFavs = favs ?? [];
      let seeded: string[] = [];
      try { seeded = JSON.parse(localStorage.getItem(SEEDED_KEY) ?? '[]'); } catch {}
      const toSeed = curated.filter(id => !seeded.includes(id));
      if (toSeed.length > 0) {
        const favSet = new Set(currentFavs);
        // Only ids that really got favorited count as seeded, so a failed write is retried.
        const done: string[] = [];
        for (const id of toSeed) {
          if (!favSet.has(id)) {
            try { await window.claude.skills.setFavorite(id, true); favSet.add(id); done.push(id); } catch { /* benign: id stays unseeded, so the next load retries it */ }
          } else {
            done.push(id);
          }
        }
        localStorage.setItem(SEEDED_KEY, JSON.stringify([...new Set([...seeded, ...done])]));
        setFavorites(Array.from(favSet));
      } else {
        setFavorites(currentFavs);
      }
    }).catch((err) => {
      console.error('[SkillContext] Failed to load:', err);
      setLoadError(plainMessage(err));
    }).finally(() => setLoading(false));
  }, []);
  useEffect(() => { load(); }, [load]);
  // Only Retry shows loading; the reconnect re-run keeps what is on screen.
  const retryLoad = useCallback(() => { setLoading(true); load(); }, [load]);
  // Reload after a remote reconnect (a read lost in the drop); seeding is safe to re-run.
  useOnRemoteReconnect(() => { loadCommands(); load(); });


  const refreshInstalled = useCallback(async () => {
    const inst = await window.claude.skills.list();
    setInstalled(inst);
    // A list that loaded answers an earlier failed load.
    setLoadError(null);
  }, []);

  const setFavoriteAction = useCallback(async (id: string, favorited: boolean) => {
    await window.claude.skills.setFavorite(id, favorited);
    setFavorites(prev => favorited ? [...new Set([...prev, id])] : prev.filter(f => f !== id));
  }, []);

  const setChipsAction = useCallback(async (newChips: ChipConfig[]) => {
    await window.claude.skills.setChips(newChips);
    setChipsState(newChips);
  }, []);


  // All installed skills (CommandDrawer sorts favorites). Where Pages are not offered
  // (pages-offered.ts), /page-builder is left out.
  const drawerSkills = useMemo(
    () => (pagesOffered() ? installed : installed.filter((s) => s.pluginName !== PAGES_PLUGIN_ID && s.id !== PAGES_PLUGIN_ID)),
    [installed],
  );

  // Stable references for pass-through IPC methods (no state dependencies)
  const publish = useCallback((id: string) => window.claude.skills.publish(id), []);

  const value = useMemo<SkillContextValue>(() => ({
    installed, favorites, chips, loadError, loading, drawerSkills, drawerCommands, refreshCommands: loadCommands,
    refreshInstalled, retryLoad, setFavorite: setFavoriteAction, setChips: setChipsAction,
    publish,
  }), [installed, favorites, chips, loadError, loading, drawerSkills, drawerCommands, loadCommands,
       refreshInstalled, retryLoad, setFavoriteAction, setChipsAction,
       publish]);

  return <SkillContext.Provider value={value}>{children}</SkillContext.Provider>;
}

export function useSkills(): SkillContextValue {
  const ctx = useContext(SkillContext);
  if (!ctx) throw new Error('useSkills must be used within SkillProvider');
  return ctx;
}
