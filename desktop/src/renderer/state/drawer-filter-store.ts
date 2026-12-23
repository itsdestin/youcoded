import { useSyncExternalStore } from 'react';

/** The command drawer's slash-search text, outside React state so a keystroke re-renders
 *  only the drawer. One store per App instance, so two App trees never share a filter. */
export interface DrawerFilterStore {
  get: () => string | undefined;
  /** Stable identity — safe to pass straight down as InputBar's `onDrawerSearch`. */
  set: (value: string | undefined) => void;
  subscribe: (listener: () => void) => () => void;
}

export function createDrawerFilterStore(): DrawerFilterStore {
  let value: string | undefined;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (next) => {
      if (next === value) return;
      value = next;
      for (const l of listeners) l();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

const noStore = { subscribe: () => () => {}, get: () => undefined };

/** With no store, returns undefined and subscribes to nothing. */
export function useDrawerFilter(store: DrawerFilterStore | undefined): string | undefined {
  const s = store ?? noStore;
  return useSyncExternalStore(s.subscribe, s.get, s.get);
}
