import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from 'react';

// Centralized dismissal stack. Overlays call useEscClose(open, onClose); a
// LIFO stack tracks them. The stack is triggered from two sources:
//   1. ESC keydown on the window (desktop primary input). The capture-phase
//      listener invokes the top entry's onClose (it leaves the stack when
//      that overlay actually closes — see activeTop).
//   2. useDismissTop() — imperative entry point used by the Android
//      hardware-back bridge in App.tsx. Same activeTop() body as the keydown
//      listener; back press is NOT synthesized as a keyboard event.
//
// When the stack is empty, ESC falls through to the chat-passthrough handler
// in App.tsx (which forwards \x1b to the PTY to interrupt Claude). On Android
// the hardware-back callback is disabled when the stack is empty (Android
// default — back backgrounds the app), so the chat-passthrough is never
// reached from a back press.
//
// Reasons for the indirection:
//   1. LIFO semantics — if two overlays are open, only the top one closes per ESC press.
//   2. preventDefault'd events signal to the chat-passthrough listener that an
//      overlay consumed the keypress, so we don't both close an overlay AND
//      interrupt Claude on a single ESC.
//   3. Single source of truth for "is any overlay open right now".

type Closer = {
  id: number;
  ref: React.MutableRefObject<() => void>;
  /** Set for a PANEL that stays open beside the chat (the files drawer). */
  layeredWhile?: React.MutableRefObject<(() => boolean) | undefined>;
  /** A panel entry that already took its one Escape while the keyboard was
   *  elsewhere — see activeTop. */
  spent?: boolean;
  /** Takes Escape but is not a popup: the app under it stays usable (the guided tour's bubble). */
  notPopup?: boolean;
};

type StoreListener = () => void;

class EscStore {
  private stack: Closer[] = [];
  private listeners = new Set<StoreListener>();
  /** When Back or Escape last closed something — so a closing can be told apart from navigating away. */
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

  // WHY the entry is not popped: it belongs to the hook, and leaves the stack
  // only when the hook's `open` goes false or it unmounts (the effect cleanup).
  // A LAYERED overlay — the Resume browser closing its Organize sheet, then its
  // expanded row, then itself — peels one layer per press and stays open; when
  // this used to pop, that first press silently dropped the browser off the
  // stack, so later presses did nothing to it and fell through to the chat,
  // interrupting the assistant. An overlay that really closes still leaves the
  // stack via its cleanup (React flushes a keypress's effects before the next
  // keypress), so one press still closes exactly one thing.
  //
  // A PANEL beside the chat is the exception (review 2026-09-23, F2): the files
  // drawer is open for most of a reply — the app opens it itself — and Escape
  // is how the user stops the assistant. So, exactly as before the fix above,
  // the panel takes at most ONE Escape while the keyboard is elsewhere and is
  // then `spent`: the next press goes to the chat. Its layered peeling applies
  // only while focus is inside the panel (`layeredWhile`).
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
  hasPopup(): boolean {
    return this.stack.some((c) => !c.layeredWhile && !c.notPopup);
  }

  /** The real top, spent or not — what the Android Back button acts on. */
  top(): Closer | undefined {
    return this.stack[this.stack.length - 1];
  }

  // WHY every entry counts, spent or not (re-review C2): this drives Android's
  // Back interception (App.tsx → MainActivity). Counting a spent drawer as
  // empty turned Back off, so the second Back sent the app to the background
  // with the files drawer still open. The "one Escape, then the chat" rule is
  // a KEYBOARD rule (the stop key); Back has no chat to reach.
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

// Soft-fail when no provider is mounted: the hook becomes a no-op rather than
// throwing. Production always has the provider at App root, so the real path
// is always exercised. The soft-fail keeps isolated component tests (which
// render a subtree without the provider) from needing a wrapper — missing
// provider is visible as "ESC doesn't close overlays" during dev, not as a
// cascade of test crashes. Follows the same pattern as React Router hooks.
export function useEscClose(
  open: boolean,
  onClose: () => void,
  // For a panel that stays open beside the chat: true while its layered
  // peeling should apply (keyboard focus inside it). See EscStore.activeTop.
  opts?: { layeredWhile?: () => boolean;
    // WHY (final review F40): the guided tour's corner bubble takes Escape (it ends the tour) but
    // covers nothing — its "do it now" steps ask the user to use the app under it, sending a
    // message with Enter among them. Counted as a popup, it made the message box and the chat
    // cards stand down on Enter for the whole tour.
    notPopup?: boolean },
): () => boolean {
  const store = useContext(EscStoreContext);
  const ref = useRef(onClose);
  useLayoutEffect(() => { ref.current = onClose; }, [onClose]);
  const layeredRef = useRef(opts?.layeredWhile);
  useEffect(() => { layeredRef.current = opts?.layeredWhile; });
  const isPanel = !!opts?.layeredWhile;
  const notPopup = !!opts?.notPopup;

  // WHY useLayoutEffect (2026-09-24): registered in a passive effect, a popup
  // was on screen for a moment before it joined the Esc stack, so an Esc in
  // that gap closed the layer UNDER it (seen as a load-only failure of
  // ModelSwitchPrompt.test "Esc closes only the question"). Registering in the
  // same commit that shows it closes the gap.
  // The entry's id, so the caller can ask "am I the top overlay?" (useEnterToConfirm).
  const idRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!store || !open) return;
    const id = nextId++;
    idRef.current = id;
    store.push({ id, ref, ...(isPanel ? { layeredWhile: layeredRef } : {}), ...(notPopup ? { notPopup } : {}) });
    return () => { store.remove(id); if (idRef.current === id) idRef.current = null; };
  }, [open, store, isPanel, notPopup]);

  // WHY returned (close-session-friction proposal 2): a popup's Enter-to-confirm must not fire
  // while another overlay sits on top of it (the rename popup over the close prompt, a menu
  // opened inside it). The stack already knows the order, so it answers that question — no
  // second registry to drift. Stable identity; true without a provider (nothing to be under).
  return useCallback(() => {
    if (!store) return true;
    return idRef.current !== null && store.top()?.id === idRef.current;
  }, [store]);
}

/**
 * A stable `() => boolean`: is a popup open right now? For window-level key listeners that act
 * on the chat — the chat's permission/question cards and the message box — so an Enter meant for
 * a popup never answers a card or sends a message behind it.
 *
 * WHY (Destin, approved in chat 2026-10-12, close-session-friction): with a popup open, Enter
 * pressed on an empty spot reached the message box's window listener first, which sent the draft
 * and marked the key handled — so the popup's own Enter stood down — and a waiting chat card
 * could answer the same key. The files drawer beside the chat is a PANEL, not a popup: it stays
 * open through a reply, so it does not count. Read at key time, never subscribed: a listener
 * needs the answer only when a key arrives, and nothing re-renders for it (performance rule 3).
 * False without a provider (isolated tests render no stack).
 */
export function usePopupOpen(): () => boolean {
  const store = useContext(EscStoreContext);
  return useCallback(() => !!store?.hasPopup(), [store]);
}

/**
 * True while something has joined the Escape stack ABOVE an open overlay: a popup opened from it. `isTop` is the
 * function that overlay's own useEscClose returned. WHY (Destin, 2026-12-09, the phone menu's Session details "and
 * closing it is bugged out"): the full-screen phone menu sits at z-9000, above every popup layer, so it used to close
 * for a popup and be rebuilt when the popup closed. With this it can stay and step below the popup instead.
 * Subscribed, so the overlay redraws only when the stack changes, never per frame.
 */
export function useEscCovered(open: boolean, isTop: () => boolean): boolean {
  const store = useContext(EscStoreContext);
  return useSyncExternalStore(
    useCallback((l) => (store ? store.subscribe(l) : () => {}), [store]),
    // `top()` first: before the overlay's own entry lands (its layout effect) the stack may be empty, and an empty
    // stack is never "covered".
    () => open && !!store?.top() && !isTop(),
    () => false,
  );
}

export function useEscStackEmpty(): boolean {
  const store = useContext(EscStoreContext);
  // Without a provider there's no stack, so treat it as empty. Matches the
  // soft-fail model above.
  return useSyncExternalStore(
    useCallback((l) => (store ? store.subscribe(l) : () => {}), [store]),
    useCallback(() => (store ? store.isEmpty : true), [store]),
    useCallback(() => true, []),
  );
}

/** How many things Escape/Back can close right now (the browser's Back, use-browser-back.ts, holds one history entry
 *  while this is above zero and re-holds it after each Back that leaves something still open). */
export function useEscStackDepth(): number {
  const store = useContext(EscStoreContext);
  return useSyncExternalStore(
    useCallback((l) => (store ? store.subscribe(l) : () => {}), [store]),
    useCallback(() => (store ? store.ids().length : 0), [store]),
    useCallback(() => 0, []),
  );
}

// Imperative dismissal trigger — invokes the top of the stack's
// onClose. Used by the Android hardware-back bridge so back press doesn't
// synthesize a keyboard event. ESC keydown listener and this hook share
// the same activeTop() body; behavior is identical regardless of trigger source.
//
// The returned function is stable across renders (keyed only on the store
// identity, which never changes within a provider). Callers can safely
// cache it in a ref or pass it as a dependency without retriggering effects.
export function useDismissTop(): () => void {
  const store = useContext(EscStoreContext);
  return useCallback(() => {
    if (!store) return;
    // Back peels the drawer's layers and then closes it — every press, focus
    // or not (re-review C2); the spent rule is for Escape only.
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
 * Back from a place opened out of a menu comes back to that menu (Destin, 2026-12-07: "back gestures
 * dont go back properly, all return to chat"). The phone menu closes as it opens a place (Settings,
 * Projects, Games, a page), so Back used to close the place and land on the chat.
 *
 * Call the returned function right before opening the place. It watches what the place adds to the
 * stack: when those entries all leave because of Back or Escape, `reopen` runs. When the place adds
 * nothing (a page is a view, not a popup), it adds its own entry, so Back still has somewhere to go.
 * A place that closes any other way (the user tapped into a chat from it) forgets the way back.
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
      // `always`: a popup the menu stepped aside for (the close question, rename) brings it back however it
      // closes — Save, Cancel or Back (outside UX tester U5, 2026-12-07).
      if (byBack || opts?.always) reopen();
    });
    // Two frames: the place mounts and registers in the frame after it is opened.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      added = store.ids().filter((id) => !before.has(id));
      if (added.length) return;
      // Nothing opened (a close that needed no question): straight back.
      if (opts?.always) { done(); reopen(); return; }
      ownId = nextId++;
      const ref = { current: () => { done(); reopen(); } };
      added = [ownId];
      store.push({ id: ownId, ref });
    }));
    // The caller forgets the way back (the menu reopened some other way).
    return done;
  }, [store]);
}
