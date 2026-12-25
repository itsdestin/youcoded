import { createContext, useCallback, useContext, useMemo, useSyncExternalStore } from 'react';
import type { Dispatch, ReactNode } from 'react';
import { artifactReducer, initialArtifactState } from './artifact-tracker';
import type { ArtifactState } from './artifact-tracker';
import type { ArtifactAction } from './artifact-actions';

// A store with a stable identity, not a plain context value: a context value that
// changed on every artifact dispatch re-rendered every session's ChatView and tool cards.
//
// Selector rule: return a value the state already holds or a primitive — never build a
// new object/array inside the selector (`?? []` included), or every dispatch looks like
// a change and React warns about an uncached snapshot. Default outside the selector.

export interface ArtifactStore {
  getState: () => ArtifactState;
  subscribe: (callback: () => void) => () => void;
  dispatch: Dispatch<ArtifactAction>;
}

/** A fixed state plus dispatch, for tests and workbench mockups that script a state;
 *  a new object here re-renders readers through context. */
export interface ArtifactContextValue {
  state: ArtifactState;
  dispatch: Dispatch<ArtifactAction>;
}

export function createArtifactStore(initial: ArtifactState = initialArtifactState): ArtifactStore {
  let state = initial;
  const listeners = new Set<() => void>();

  const dispatch: Dispatch<ArtifactAction> = (action) => {
    const next = artifactReducer(state, action);
    if (next === state) return;
    state = next;
    for (const cb of listeners) cb();
  };
  return {
    getState: () => state,
    subscribe: (cb) => {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
    dispatch,
  };
}

export const ArtifactContext = createContext<ArtifactStore | ArtifactContextValue | null>(null);

const noopUnsubscribe = () => {};
const noopSubscribe = () => noopUnsubscribe;

function isStore(v: ArtifactStore | ArtifactContextValue): v is ArtifactStore {
  return typeof (v as ArtifactStore).subscribe === 'function';
}

/** The store under this component, or null without a provider (buddy window, workbench
 *  tool gallery, tests). A scripted value is wrapped in a store that never notifies. */
export function useArtifactStoreOptional(): ArtifactStore | null {
  const v = useContext(ArtifactContext);
  return useMemo(() => {
    if (v == null) return null;
    if (isStore(v)) return v;
    return { getState: () => v.state, subscribe: noopSubscribe, dispatch: v.dispatch };
  }, [v]);
}

function useArtifactStore(): ArtifactStore {
  const store = useArtifactStoreOptional();
  if (!store) throw new Error('useArtifact* must be used inside ArtifactProvider');
  return store;
}

function useSelectFrom<T>(store: ArtifactStore | null, selector: (s: ArtifactState) => T): T | undefined {
  const subscribe = useCallback(
    (cb: () => void) => (store ? store.subscribe(cb) : noopUnsubscribe),
    [store],
  );
  const getSnapshot = () => (store ? selector(store.getState()) : undefined);
  return useSyncExternalStore(subscribe, getSnapshot);
}

export function useArtifactSelector<T>(selector: (s: ArtifactState) => T): T {
  return useSelectFrom(useArtifactStore(), selector) as T;
}

/** `undefined` without a provider, so file chips and tool previews degrade. */
export function useArtifactSelectorOptional<T>(selector: (s: ArtifactState) => T): T | undefined {
  return useSelectFrom(useArtifactStoreOptional(), selector);
}

export function useArtifactDispatch(): Dispatch<ArtifactAction> {
  return useArtifactStore().dispatch;
}

export function useArtifactDispatchOptional(): Dispatch<ArtifactAction> | null {
  return useArtifactStoreOptional()?.dispatch ?? null;
}

export function ArtifactProvider({
  store,
  value,
  children,
}: {
  /** App's real store, created once. */
  store?: ArtifactStore;
  value?: ArtifactContextValue;
  children: ReactNode;
}) {
  return <ArtifactContext.Provider value={store ?? value ?? null}>{children}</ArtifactContext.Provider>;
}
