import type { TranscriptEvent } from '../../../../shared/types';
import type { MockStore } from '../mock-store';

// Workbench fake: what more than one namespace shares: the store, the page switches, the subscribers.

/** Each namespace is typed against the real contract; `Partial` allows implementing some methods. */
export type Ns<K extends keyof Window['claude']> = Partial<Window['claude'][K]>;

/** Main's session:focus-request. session.create fires it for a reused writer (as ipc-handlers.ts does);
 * App listens through buddy.onFocusSession. */
export const focusSessionSubs = new Set<(sessionId: string) => void>();

export function createContext(store: MockStore) {
  // `location` is guarded because this can load under node.
  const activeScenario = typeof location === 'undefined'
    ? 'default'
    : new URLSearchParams(location.search).get('scenario') ?? 'default';
  // One subscriber set per real event the UI re-fetches on.
  const subs = {
    created: new Set<(s: any) => void>(),
    destroyed: new Set<(id: string, exitCode: number, focusSessionId?: string | null) => void>(),
    handedOver: new Set<(oldId: string, newId: string) => void>(),
    renamed: new Set<(id: string, name: string) => void>(),
    meta: new Set<(id: string, meta: any) => void>(),
    // Transcript and hook subscribers for scripted replies.
    transcript: new Set<(e: TranscriptEvent) => void>(),
    hook: new Set<(e: any) => void>(),
  };
  /** Applies a write only when writes are allowed. EVERY {ok}-shaped write must go through this, or the
   * `refused` scenario falsely passes a revert path. */
  const write = (mutate: () => void): Promise<{ ok: boolean }> => {
    if (store.refuseWrites) return Promise.resolve({ ok: false });
    mutate();
    return Promise.resolve({ ok: true });
  };
  // A key saved through the fake Connect dialog, so the card re-reads as having one.
  const openrouterKey = { saved: false };
  // `[]` is wrong here: sync-dot-state.ts does `status.spaces.find(...)` after a null check only, which
  // crashes Project View. Sync is enabled with one space per dot state so every pill string can be judged.
  const descriptions: Record<string, string | null> = {};
  const descriptionFor = (path: string, seeded?: string | null) =>
    path in descriptions ? descriptions[path] : (seeded ?? null);
  const SYNC_NOW = Date.now();
  // A fixed moment for practice LOG lines, which print absolute times.
  const PRACTICE_LOG_CLOCK = Date.UTC(2026, 8, 30, 14, 5, 0);
  // `?remote=setup
  // connected` renders a real Remote Access state; `?lease=held:<device>` raises the
  // takeover dialog on resume.
  const remoteSwitch = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('remote') : null;
  const leaseSwitch = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('lease') : null;
  const leaseMode = leaseSwitch?.split(':', 1)[0];
  const leaseHolder = leaseSwitch?.includes(':') ? leaseSwitch.slice(leaseSwitch.indexOf(':') + 1) : null;
  const lease = { released: false };
  // `&student=1` (also read by scenarios.ts): the student persona owns Project View, Session Files and
  // resumed history, so a promo never shows this repo's files.
  const studentSwitch = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('student') === '1';
  // `&projects=none`: no projects, for the first-run explainer. A switch, since the `empty` scenario has no
  // sessions and so no Projects button.
  const noProjectsSwitch = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('projects') === 'none';
  // The restart asks through the window's own close prompt, as main does.
  const restartAsk: {
    listener: ((req: { requestId: string; sessions: number; reason?: 'update' | 'restart' }) => void) | null;
    settle: ((restarting: boolean) => void) | null;
  } = { listener: null, settle: null };
  // Registrars return their unsubscribe synchronously, never a promise. sessionRenamed is registered but
  // never fired: renames come from main's auto-namer.
  const unseen = { opened: false };
  return { store, activeScenario, openrouterKey, descriptions, studentSwitch, SYNC_NOW, noProjectsSwitch, descriptionFor, leaseHolder, leaseMode, lease, PRACTICE_LOG_CLOCK, remoteSwitch, subs, write, restartAsk, unseen };
}

export type MockContext = ReturnType<typeof createContext>;
