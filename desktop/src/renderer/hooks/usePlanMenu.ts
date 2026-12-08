import { useEffect, useRef, useState } from 'react';
import { parsePlanMenu, type PlanMenuRead } from '../parser/plan-menu-parser';
import { getVisibleScreenText, onBufferReady } from './terminal-registry';
import { useOnScreen } from '../state/on-screen-context';
import { useWatchState } from '../state/watch-state';

/** How often to re-read even without terminal output — the card's
 *  "can't read the options" fallback is time-based, and a static screen
 *  produces no buffer-ready events at all. */
const REREAD_MS = 500;

function keyOf(r: PlanMenuRead): string {
  return r.status === 'ready'
    ? `ready|${r.menu.signature}|${r.menu.selectedNumber}|${r.menu.feedbackDraft}`
    : r.status === 'unreadable' ? `unreadable|${r.reason}` : 'absent';
}

/**
 * The plan-approval menu as it currently appears in this session's terminal.
 *
 * Reads the SAME xterm buffer the prompt detector reads (terminal-registry), so
 * it works wherever the session's terminal is mounted: desktop, Android's
 * WebView and a remote browser all mount one per Claude Code session from the
 * moment it starts (SessionTerminal.tsx). Re-renders only when what the card
 * would draw changes — not on every buffer flush.
 */
export function usePlanMenu(sessionId: string, requestId?: string): PlanMenuRead {
  const onScreen = useOnScreen();
  const watched = useWatchState(sessionId) !== undefined;
  const [read, setRead] = useState<PlanMenuRead>(() => parsePlanMenu(getVisibleScreenText(sessionId)));
  const keyRef = useRef(keyOf(read));

  useEffect(() => {
    // WHY: hidden cards keep their last reading without polling/subscribing;
    // showing the card again performs the same immediate fresh check.
    if (!onScreen) return;
    let active = true;
    // Destin, watching deck W-13: full parity. A chat another device runs has no terminal here: its plan menu is read off the running device's own screen (read-only), the same twice a second.
    if (watched) {
      if (!requestId) return;
      const ask = async () => {
        const r = await window.claude.mesh?.watchCall?.(sessionId, 'prompt:menu', { requestId }).catch(() => null); // benign: no answer is drawn as an unreadable menu on the next line, never as a guess
        if (!active) return;
        const next: PlanMenuRead = r && r.ok && r.result && typeof r.result === 'object' ? (r.result as PlanMenuRead) : { status: 'unreadable', reason: 'not-a-menu' } as PlanMenuRead;
        const k = keyOf(next);
        if (k !== keyRef.current) { keyRef.current = k; setRead(next); }
      };
      void ask();
      const timer = setInterval(() => { void ask(); }, REREAD_MS + 200);
      return () => { active = false; clearInterval(timer); };
    }
    const check = () => {
      // Registry catch-up callbacks may already be queued when unsubscribed.
      if (!active) return;
      const next = parsePlanMenu(getVisibleScreenText(sessionId));
      const k = keyOf(next);
      if (k !== keyRef.current) {
        keyRef.current = k;
        setRead(next);
      }
    };
    check();
    const unsub = onBufferReady((sid) => { if (sid === sessionId) check(); });
    const timer = setInterval(check, REREAD_MS);
    return () => { active = false; unsub(); clearInterval(timer); };
  }, [sessionId, onScreen, watched, requestId]);

  return read;
}

/** Resolve on this session's next terminal update, or after `ms`. */
export function nextTerminalUpdate(sessionId: string, ms: number): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    // WHY `armed`: onBufferReady fires a catch-up call for every terminal right
    // after subscribing (terminal-registry.ts). Counting that as "the screen
    // changed" would make every wait return at once and the driver's poll loop
    // spin (microtask-only waits would also starve the terminal's own writes).
    // Subscribe FIRST, then queue the arming: the catch-up microtask is queued
    // by the subscribe call, so it runs before `armed` flips and is ignored.
    let armed = false;
    const finish = () => { if (done) return; done = true; unsub(); clearTimeout(timer); resolve(); };
    const unsub = onBufferReady((sid) => { if (armed && sid === sessionId) finish(); });
    queueMicrotask(() => { armed = true; });
    const timer = setTimeout(finish, ms);
  });
}
