import type { TranscriptEvent } from '../../../../shared/types';
import type { MockStore } from '../mock-store';

// Workbench fake: what more than one namespace shares: the store, the page switches, the subscribers.

/** Each namespace is typed against the real consumer contract, so `tsc` rejects
 *  a wrong method name or signature. `Partial` is what lets the mock implement
 *  three of a namespace's twelve methods — the three still have to match.
 *  Spec §1.3. */
export type Ns<K extends keyof Window['claude']> = Partial<Window['claude'][K]>;

/** Hand-written channel implementations, backed by the store. */
// Main's session:focus-request, as the workbench's one window receives it.
// session.create fires it for a reused writer (as ipc-handlers.ts createSession
// does); buddy.onFocusSession is how App listens for it.
export const focusSessionSubs = new Set<(sessionId: string) => void>();

export function createContext(store: MockStore) {
  // `location` is guarded the same way latencyFromQuery() above guards it —
  // this module has no node-test importer today, but the pattern is load-
  // bearing everywhere else in the workbench and cheap to keep consistent.
  const activeScenario = typeof location === 'undefined'
    ? 'default'
    : new URLSearchParams(location.search).get('scenario') ?? 'default';
  // Subscriber sets, one per real event the renderer listens for. These are the
  // channels the UI actually re-fetches on — see the WHY on the emits below.
  const subs = {
    created: new Set<(s: any) => void>(),
    destroyed: new Set<(id: string, exitCode: number, focusSessionId?: string | null) => void>(),
    renamed: new Set<(id: string, name: string) => void>(),
    meta: new Set<(id: string, meta: any) => void>(),
    // Scripted replies: transcript/hook subscribers a played reply emits into.
    transcript: new Set<(e: TranscriptEvent) => void>(),
    hook: new Set<(e: any) => void>(),
  };
  /** Applies a mutation only when writes are allowed, so the refused scenario
   *  exercises the components' revert paths rather than silently succeeding.
   *  EVERY {ok}-shaped write goes through this — including defaults.set. A
   *  write that quietly succeeds under `refused` teaches the reviewer the
   *  revert path is fine when it never ran. */
  const write = (mutate: () => void): Promise<{ ok: boolean }> => {
    if (store.refuseWrites) return Promise.resolve({ ok: false });
    mutate();
    return Promise.resolve({ ok: true });
  };
  // A key saved through the fake Connect dialog, so the card re-reads as
  // having one — the real registry does the same after setKey.
  const openrouterKey = { saved: false };
  // Another routing-shaped gate the `[]` default gets WRONG rather than merely
  // empty: sync-dot-state.ts:38 does `status.spaces.find(...)` behind a
  // `if (!status) return null` guard. `[]` is not null, so it sails past the
  // guard and `[].spaces` is undefined — opening Project View threw
  // "Cannot read properties of undefined (reading 'find')".
  // Shape from sync-spaces/service.ts:420. Sync off is the honest state here:
  // there is no sync engine behind a browser tab.
  //
  // MOCKUP (2026-08-05 project-description design): sync is ENABLED here, with
  // one space per dot state, because the design moves the sync readout into a
  // pill and the only way to judge that is to see every state it must hold —
  // including the two long gray sentences and the red error message, which are
  // the strings a pill is least able to survive. `enabled: false` short-circuits
  // syncDotFor to the same gray for everything (sync-dot-state.ts:62), which
  // would have shown one state and hidden the hard three.
  const descriptions: Record<string, string | null> = {};
  const descriptionFor = (path: string, seeded?: string | null) =>
    path in descriptions ? descriptions[path] : (seeded ?? null);
  const SYNC_NOW = Date.now();
  // A fixed moment for practice LOG lines, which print absolute times (see sync.getLog).
  // "Ago" texts keep using SYNC_NOW: they read the same on every run already.
  const PRACTICE_LOG_CLOCK = Date.UTC(2026, 8, 30, 14, 5, 0);
  // Promo switches (dev-only, like ?signedIn=1). `?remote=setup|connected` makes
  // the Settings → Remote Access popup render a real state instead of the
  // catch-all's [] (which reads as "Disabled"); `?lease=held:<device>` makes a
  // resume raise the "active on another device" takeover dialog.
  const remoteSwitch = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('remote') : null;
  const leaseSwitch = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('lease') : null;
  const leaseMode = leaseSwitch?.split(':', 1)[0];
  const leaseHolder = leaseSwitch?.includes(':') ? leaseSwitch.slice(leaseSwitch.indexOf(':') + 1) : null;
  const lease = { released: false };
  // `&student=1` (scenarios.ts reads the same flag for sessions/past/tags):
  // the student persona also owns Project View, the Session Files drawer and
  // the history of a resumed session below, so a promo scene never shows the
  // YouCoded repo's own files behind a student's conversation.
  const studentSwitch = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('student') === '1';
  // `&projects=none`: the project index answers with NO projects, so the
  // Projects screen's first-run explainer (ProjectsEmptyCard) is reachable.
  // WHY a switch and not a scenario: the `empty` scenario has no sessions, so
  // the header — and its Projects button — never renders there (same trap the
  // arcade switch above documents). This composes with any scenario.
  const noProjectsSwitch = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('projects') === 'none';
  // Shared by windowNs and update.restartToUpdate (#183): the restart asks through the
  // window's own close prompt, exactly as main will.
  const restartAsk: {
    listener: ((req: { requestId: string; sessions: number; reason?: 'update' }) => void) | null;
    settle: ((restarting: boolean) => void) | null;
  } = { listener: null, settle: null };
  // Registrars return their unsubscribe synchronously — never a promise. The
  // shim's withLatency() passes non-promise returns through untouched for
  // exactly this reason.
  //
  // sessionRenamed is registered but never fired: preload has no renderer-side
  // rename writer (renames are emitted by the main process's auto-namer), so
  // there is nothing in a browser-only workbench that could trigger one.
  const unseen = { opened: false };
  return { store, activeScenario, openrouterKey, descriptions, studentSwitch, SYNC_NOW, noProjectsSwitch, descriptionFor, leaseHolder, leaseMode, lease, PRACTICE_LOG_CLOCK, remoteSwitch, subs, write, restartAsk, unseen };
}

export type MockContext = ReturnType<typeof createContext>;
