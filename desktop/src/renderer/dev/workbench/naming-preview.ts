import type { NamingApi, NamingPreferences } from '../../components/assistant-settings/naming-api';

/** In-memory fake: no title generation, disk writes or paid calls. */
export function createNamingPreview(onTitle?: (id: string, title: string) => void, options?: {
  wait: () => Promise<void>; refuseWrites: () => boolean;
}): NamingApi {
  // Delay BEFORE mutating so pending/refused previews cannot paint success.
  const wait = async (write = false) => {
    await options?.wait();
    if (write && options?.refuseWrites()) throw new Error('Preview save refused. Your changes were not saved.');
  };
  let preferences: NamingPreferences = { mode: 'basic', model: null };
  const titles = new Map<string, string>();
  const originals = new Map<string, string>();
  return {
    get: async () => { await wait(); return { ...preferences }; },
    set: async (value) => { await wait(true); preferences = { ...value }; },
    title: async (id, fallback) => {
      await wait();
      if (!originals.has(id)) originals.set(id, fallback);
      return { title: titles.get(id) ?? originals.get(id)!, manual: titles.has(id) };
    },
    rename: async (id, title) => {
      await wait(true);
      if (!title.trim()) throw new Error('Enter a name.');
      titles.set(id, title.trim()); onTitle?.(id, title.trim());
    },
  };
}
