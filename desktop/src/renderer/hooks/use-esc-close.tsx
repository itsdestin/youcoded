import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from 'react';

// Central dismissal stack: overlays register with useEscClose, one press closes only the top
// (ESC keydown, or useDismissTop for Android Back). A consumed Escape is preventDefault'd so
// App.tsx's chat passthrough (\x1b to the PTY) does not also interrupt Claude; with an empty
// stack it does.

type Closer = {
  id: number;
  ref: React.MutableRefObject<() => void>;
  /** Set for a PANEL that stays open beside the chat (the files drawer). */
  layeredWhile?: React.MutableRefObject<(() => boolean) | undefined>;
  /** A panel that already took its one Escape while focus was elsewhere (see activeTop). */
  spent?: boolean;
  /** Takes Escape but is not a popup: the app under it stays usable (the guided tour's bubble). */
  notPopup?: boolean;
  /** A small card beside the chat: Enter still counts it as a popup, chat shortcuts that cannot act on it do not. */
  floating?: boolean;
  /** A whole screen that can hold a chat of its own (an open page): that chat is covered only by what is above it. */
  screen?: boolean;
};

type StoreListener = () => void;

class EscStore {
  private stack: Closer[] = [];
  private listeners = new Set<StoreListener>();
  /** When Back or Escape last closed something, to tell a closing from navigating away. */
  lastDismissAt = 0;
  noteDismiss() { this.lastDismissAt = performance.now(); }
  ids(): number[] { return this.stack.map((c) => c.id); }

  push(closer: Closer) {
    this.stack.push(closer);
    this.emit();
  }

  remove(id: number) {
    const before = this.stack.length;
    this.stack = this.stack.filter((c) => c.id !== id);
    if (this.stack.length !== before) this.emit();
  }

  // The entry is not popped here: the hook removes it when `open` goes false or it unmounts,
  // so a layered overlay can peel one layer per press and stay on the stack.
  // A PANEL beside the chat takes at most ONE Escape while focus is elsewhere, then is
  // `spent` and the next press stops the assistant; it peels layers only with focus inside
  // (`layeredWhile`).
  activeTop(): Closer | undefined {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const c = this.stack[i];
      if (!c.spent || c.layeredWhile?.current?.()) return c;
    }
    return undefined;
  }

  /** Called with the entry that just handled a press. */
  handled(c: Closer) {
    if (!c.layeredWhile) return;
    const inside = !!c.layeredWhile.current?.();
    if (c.spent !== !inside) { c.spent = !inside; this.emit(); }
  }

  /** A popup (not a panel beside the chat) is open somewhere. */
  hasPopup(coveringOnly = false, aboveScreen = false): boolean {
    const from = aboveScreen ? this.stack.map((c) => !!c.screen).lastIndexOf(true) + 1 : 0;
    return this.stack.slice(from).some((c) => !c.layeredWhile && !c.notPopup && !(coveringOnly && c.floating));
  }

  /** The real top, spent or not — what the Android Back button acts on. */
  top(): Closer | undefined {
    return this.stack[this.stack.length - 1];
  }

  /** Is this the top popup? A later notPopup entry (a reading, a text field) covers nothing. */
  isTop(id: number): boolean {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      if (this.stack[i].id === id) return true;
      if (!this.stack[i].notPopup) return false;
    }
    return false;
  }

  hasCovering(): boolean {
    return this.stack.some((c) => !c.notPopup);
  }

  // Spent entries count: this drives Android's Back interception, and "one Escape, then the
  // chat" is a keyboard rule only.
  get isEmpty(): boolean {
    return this.stack.length === 0;
  }

  subscribe(l: StoreListener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  private emit() {
    for (const l of this.listeners) l();
  }
}

const EscStoreContext = createContext<EscStore | null>(null);

let nextId = 1;

export function EscCloseProvider({ children }: { children: React.ReactNode }): React.ReactElement {
  const storeRef = useRef<EscStore | null>(null);
  if (storeRef.current === null) storeRef.current = new EscStore();
  const store = storeRef.current;

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const top = store.activeTop();
      if (!top) return;
      e.preventDefault();
      e.stopPropagation();
      store.noteDismiss();
      store.handled(top);
      try {
        top.ref.current();
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('[useEscClose] onClose threw:', err);
      }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [store]);

  return <EscStoreContext.Provider value={store}>{children}</EscStoreContext.Provider>;
}

// A no-op without a provider, so isolated component tests need no wrapper.
export function useEscClose(
  open: boolean,
  onClose: () => void,
  // For a panel beside the chat: true while layered peeling applies.
  opts?: { layeredWhile?: () => boolean;
    // Takes Escape but covers nothing (the guided tour bubble): counted as a popup it would make
    // Enter stand down in the message box and chat cards.
    notPopup?: boolean;
    // A floating card that covers nothing (the read-aloud offer).
    floating?: boolean;
    // See Closer.screen.
    screen?: boolean },
): () => boolean {
  const store = useContext(EscStoreContext);
  const ref = useRef(onClose);
  useLayoutEffect(() => { ref.current = onClose; }, [onClose]);
  const layeredRef = useRef(opts?.layeredWhile);
  useEffect(() => { layeredRef.current = opts?.layeredWhile; });
  const isPanel = !!opts?.layeredWhile;
  const notPopup = !!opts?.notPopup;
  const floating = !!opts?.floating;
  const screen = !!opts?.screen;

  // useLayoutEffect: registered passively, a popup is on screen before it joins the stack and
  // an Esc in that gap closes the layer under it.
  const idRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!store || !open) return;
    const id = nextId++;
    idRef.current = id;
    store.push({ id, ref, ...(isPanel ? { layeredWhile: layeredRef } : {}), ...(notPopup ? { notPopup } : {}), ...(floating ? { floating } : {}), ...(screen ? { screen } : {}) });
    return () => { store.remove(id); if (idRef.current === id) idRef.current = null; };
  }, [open, store, isPanel, notPopup, floating, screen]);

  // Returned so a popup's Enter-to-confirm can stand down while something sits on top of it.
  return useCallback(() => {
    if (!store) return true;
    return idRef.current !== null && store.isTop(idRef.current);
  }, [store]);
}

/**
 * Escape for a text field, while it has focus or is open. The provider takes Escape before any
 * field sees it, so a field that does not register here closes the screen around it instead.
 */
export function useEscInField(active: boolean, onEscape: () => void): void {
  useEscClose(active, onEscape, { notPopup: true });
}

/**
* A stable `() => boolean`: is a popup open? Window-level key listeners on the chat (question
* cards, message box) ask it, so Enter meant for a popup never answers a card or sends a
* draft. A panel beside the chat does not count. Read at key time, never subscribed.
*/
export function usePopupOpen(): (opts?: { coveringOnly?: boolean; aboveScreen?: boolean }) => boolean {
  const store = useContext(EscStoreContext);
  return useCallback((opts) => !!store?.hasPopup(opts?.coveringOnly, opts?.aboveScreen), [store]);
}

/**
* True while a popup opened from this overlay sits above it (`isTop` from its own
* useEscClose), so it can step below rather than close and rebuild. Re-renders only when the
* stack changes.
*/
export function useEscCovered(open: boolean, isTop: () => boolean): boolean {
  const store = useContext(EscStoreContext);
  return useSyncExternalStore(
    useCallback((l) => (store ? store.subscribe(l) : () => {}), [store]),
    // hasCovering() first: before our own entry lands there may be nothing over us.
    () => open && !!store?.hasCovering() && !isTop(),
    () => false,
  );
}

export function useEscStackEmpty(): boolean {
  const store = useContext(EscStoreContext);
  // No provider means an empty stack.
  return useSyncExternalStore(
    useCallback((l) => (store ? store.subscribe(l) : () => {}), [store]),
    useCallback(() => (store ? store.isEmpty : true), [store]),
    useCallback(() => true, []),
  );
}

/** How many things Escape/Back can close (use-browser-back.ts holds a history entry while >0). */
export function useEscStackDepth(): number {
  const store = useContext(EscStoreContext);
  return useSyncExternalStore(
    useCallback((l) => (store ? store.subscribe(l) : () => {}), [store]),
    useCallback(() => (store ? store.ids().length : 0), [store]),
    useCallback(() => 0, []),
  );
}

// Imperative dismissal for Android's hardware Back, so no keyboard event is synthesized.
// Stable across renders.
export function useDismissTop(): () => void {
  const store = useContext(EscStoreContext);
  return useCallback(() => {
    if (!store) return;
    // Back ignores `spent`: the drawer peels and closes on every press.
    const top = store.top();
    if (!top) return;
    store.noteDismiss();
    try {
      top.ref.current();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[useDismissTop] onClose threw:', err);
    }
  }, [store]);
}

/**
* Back from a place opened out of a menu returns to that menu. Call the returned function
* just before opening the place: when what it adds to the stack leaves because of Back or
* Escape, `reopen` runs. A place that adds nothing (a page is a view) gets an entry of its
* own. Closing any other way forgets the way back.
*/
export function useBackReturn(): (reopen: () => void, opts?: { always?: boolean }) => () => void {
  const store = useContext(EscStoreContext);
  return useCallback((reopen: () => void, opts?: { always?: boolean }) => {
    if (!store) return () => {};
    const before = new Set(store.ids());
    let added: number[] | null = null;
    let ownId: number | null = null;
    const done = () => { unsub(); if (ownId !== null) store.remove(ownId); };
    const unsub = store.subscribe(() => {
      if (!added) return;
      const now = new Set(store.ids());
      if (added.some((id) => now.has(id))) return;
      const byBack = performance.now() - store.lastDismissAt < 600;
      done();
      // `always`: reopen however the popup closed.
      if (byBack || opts?.always) reopen();
    });
    // Two frames: the place registers in the frame after it opens.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      added = store.ids().filter((id) => !before.has(id));
      if (added.length) return;
      // Nothing opened: straight back.
      if (opts?.always) { done(); reopen(); return; }
      ownId = nextId++;
      const ref = { current: () => { done(); reopen(); } };
      added = [ownId];
      store.push({ id: ownId, ref });
    }));
    // Lets the caller forget the way back.
    return done;
  }, [store]);
}
