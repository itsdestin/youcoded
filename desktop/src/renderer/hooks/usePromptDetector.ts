import { useEffect, useRef } from 'react';
import { parseInkSelect, readStartupDialog } from '../../shared/ink-select-parser';
import { setUnreadableStartupDialog } from '../state/startup-dialog-store';
import { useChatDispatch, useChatStore } from '../state/chat-context';
import { getVisibleScreenText, onBufferReady } from './terminal-registry';
import { parsePlanMenu } from '../parser/plan-menu-parser';
import { expiredToolIds, nextAbsentCount } from '../state/expired-card-resolver';
import { getCapabilities } from '../platform';
import type { SessionChatState } from '../state/chat-types';
import { PromptCardReader } from '../../shared/prompt-card-reader';
import { cardTitleFor, POST_PERMISSION_COOLDOWN_MS } from '../../shared/prompt-card-rules';

/** Is ANY permission card up, live or kept after its ask expired? A generic card never shows
*  beside one (same menu footer). Live asks: current turn only; kept ones: the whole map. */
function hasPermissionCard(session: SessionChatState | undefined): boolean {
  if (!session) return false;
  for (const id of session.activeTurnToolIds) {
    if (session.toolCalls.get(id)?.status === 'awaiting-approval') return true;
  }
  return expiredToolIds(session).length > 0;
}

export interface PromptDetectorOptions {
  /** True while this session has not started yet. */
  isStarting?: (sessionId: string) => boolean;
}

/**
* This screen's own reading of a Claude Code terminal. With `capabilities.sessionRecord` the
* COMPUTER reads terminals and publishes question cards (main/session-screens.ts); only a
* host without it (the Android runtime) draws cards here (shared/prompt-card-reader.ts).
* Per screen on every host: settling a "kept" (hook closed) card once its menu is gone, and
* reporting unreadable dialogs while a session starts.
*/
/** How long a footerless startup question must stand unchanged before the cover says so. */
export const UNSURE_SETTLE_MS = 1500;

export function usePromptDetector(options: PromptDetectorOptions = {}) {
  const chatDispatch = useChatDispatch();
  const store = useChatStore();
  // Latest options without re-subscribing.
  const optionsRef = useRef(options);
  optionsRef.current = options;
  // Only on a host with no record.
  const readersRef = useRef<Map<string, PromptCardReader>>(new Map());
  // Last "a pop-up holds the keyboard" reading sent to the host per session, only on a host with no record (see the buffer listener below).

  // Suppresses re-detection during the post-permission cooldown.
  const lastPermissionClearedRef = useRef<Map<string, number>>(new Map());
  const prevAwaitingRef = useRef<Map<string, boolean>>(new Map());

  // Consecutive menu-less flushes while a kept card waits; at two it settles.
  const expiredAbsentRef = useRef<Map<string, number>>(new Map());
  // A footerless reading waiting for the screen to stand still.
  const unsureRef = useRef<Map<string, { screen: string; timer: ReturnType<typeof setTimeout> }>>(new Map());

  // A store subscription (no host re-render) walking only activeTurnToolIds.
  useEffect(() => {
    const check = () => {
      for (const [sid, session] of store.getState()) {
        let hasAwaiting = false;
        for (const toolId of session.activeTurnToolIds) {
          const tool = session.toolCalls.get(toolId);
          if (tool && tool.status === 'awaiting-approval') { hasAwaiting = true; break; }
        }
        const wasAwaiting = prevAwaitingRef.current.get(sid) ?? false;
        // A hook ask trailing a generic card: the reader withdraws it on its next look, so look now.
        if (!wasAwaiting && hasAwaiting) readersRef.current.get(sid)?.scan();
        if (wasAwaiting && !hasAwaiting) {
          lastPermissionClearedRef.current.set(sid, Date.now());
        }
        prevAwaitingRef.current.set(sid, hasAwaiting);
      }
    };
    check();
    return store.subscribeAll(check);
  }, [store]);

  useEffect(() => {
    const readerFor = (sid: string): PromptCardReader => {
      let r = readersRef.current.get(sid);
      if (!r) {
        r = new PromptCardReader({
          readScreen: () => getVisibleScreenText(sid),
          need: () => {
            const started = !(optionsRef.current.isStarting?.(sid) ?? false);
            const session = store.getState().get(sid);
            // Only a LIVE ask owns the menu. No chat state means nothing is asking.
            const permissionCard = hasPermissionCard(session);
            if (session) for (const [, tool] of session.toolCalls) if (tool.status === 'awaiting-approval' && !tool.expired) return { asking: true, started, permissionCard };
            return { asking: false, started, permissionCard };
          },
          askClearedAt: () => lastPermissionClearedRef.current.get(sid) ?? 0,
          isAnswered: (promptId) => {
            const e = store.getState().get(sid)?.timeline.find((x) => x.kind === 'prompt' && x.prompt.promptId === promptId);
            return !!e && e.kind === 'prompt' && !!e.prompt.completed;
          },
          show: (card) => chatDispatch({
            type: 'SHOW_PROMPT', sessionId: sid, promptId: card.promptId, title: card.title, description: card.description,
            buttons: card.buttons as never, ...(card.defaultIndex !== undefined ? { defaultIndex: card.defaultIndex } : {}),
          }),
          dismiss: (promptId) => chatDispatch({ type: 'DISMISS_PROMPT', sessionId: sid, promptId }),
          now: Date.now,
          setTimer: (fn, ms) => setTimeout(fn, ms),
          clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
        });
        readersRef.current.set(sid, r);
      }
      return r;
    };

    const unsub = onBufferReady((sid: string) => {
      // Skip while a permission approval is active.
      const sessionState = store.getState().get(sid);
      if (sessionState) {
        // The kept-card rule runs BEFORE the bail below, which ignores kept cards: else one kept card
        // would switch the detector off for the session.
        const expired = expiredToolIds(sessionState);
        if (expired.length > 0) {
          const screen = getVisibleScreenText(sid);
          // Either the generic numbered menu or the plan menu counts as still asking.
          const menuPresent = !!screen && (!!parseInkSelect(screen) || parsePlanMenu(screen).status !== 'absent');
          const { count, resolve } = nextAbsentCount(menuPresent, expiredAbsentRef.current.get(sid) ?? 0);
          expiredAbsentRef.current.set(sid, count);
          if (resolve) {
            expiredAbsentRef.current.delete(sid);
            for (const toolUseId of expired) {
              const action = { type: 'PERMISSION_CARD_RESOLVED' as const, sessionId: sid, toolUseId };
              chatDispatch(action);
              window.claude?.remote?.broadcastAction?.(action);
            }
          }
        } else {
          // Nothing kept: a future expiry counts from zero.
          expiredAbsentRef.current.delete(sid);
        }
        for (const [, tool] of sessionState.toolCalls) {
          // A kept (expired) ask must not silence the parser; only a live one does.
          if (tool.status === 'awaiting-approval' && !tool.expired) return;
        }
      }

      // Post-permission cooldown: the menu may still be on screen.
      const lastCleared = lastPermissionClearedRef.current.get(sid);
      if (lastCleared && Date.now() - lastCleared < POST_PERMISSION_COOLDOWN_MS) {
        return;
      }

      // Visible screen only: serializing scrollback on every flush was very costly.
      const screen = getVisibleScreenText(sid);
      if (!screen) return;

      // While starting, report a dialog the parser cannot turn into buttons, so the Initializing
      // screen does not hang silently.
      const starting = optionsRef.current.isStarting?.(sid) ?? false;
      let readable = true;
      if (starting) {
        const menu = parseInkSelect(screen);
        readable = !!menu && cardTitleFor(menu, true, screen) !== null;
      }
      const found = starting && !readable ? readStartupDialog(screen) : null;
      // A footerless reading is also briefly true while the first screen draws, so it must stand
      // for UNSURE_SETTLE_MS. A footered dialog shows at once.
      const waiting = unsureRef.current.get(sid);
      if (waiting && (!found?.unsure || waiting.screen !== screen)) { clearTimeout(waiting.timer); unsureRef.current.delete(sid); }
      if (found?.unsure) {
        if (!unsureRef.current.has(sid)) {
          unsureRef.current.set(sid, { screen, timer: setTimeout(() => {
            // The entry stays, so an idle screen does not re-arm on every redraw.
            if (getVisibleScreenText(sid) === screen && (optionsRef.current.isStarting?.(sid) ?? false)) setUnreadableStartupDialog(sid, { heading: found.heading });
          }, UNSURE_SETTLE_MS) });
        }
      } else {
        setUnreadableStartupDialog(sid, found);
      }

      // A host with no record draws cards from this screen's terminal.
      if (!getCapabilities().sessionRecord) readerFor(sid).scan();
    });

    return () => {
      unsub();
      for (const r of readersRef.current.values()) r.dispose();
      for (const w of unsureRef.current.values()) clearTimeout(w.timer);
      unsureRef.current.clear();
      readersRef.current.clear();
    };
  }, [chatDispatch, store]);
}
