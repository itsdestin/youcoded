import { useCallback, useEffect, useRef } from 'react';
import { noteInputHere } from '../state/notify-seen';
import { useOnRemoteReconnect } from './useOnRemoteReconnect';

/** While somebody is using a screen, the computer hears about it at most this often. It forgets them after three minutes. */
export const PRESENCE_PING_MS = 10_000;
// WHY no 'scroll': the chat scrolls itself while a reply streams, which would keep an empty chair "reading" for ever. Every way a
// person scrolls (wheel, touch, keys, dragging the bar) is already here.
const INPUTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'touchmove'] as const;

/**
 * Tells the computer which conversation this screen has in front and that the person is using it (card #232). The computer alone
 * decides what counts as read (main/reply-attention.ts); this only reports. Runs in the main window, the buddy and on a phone.
 *
 * `sessionId` is null when no conversation can be read here: none is open, or something fills the screen over it.
 *
 * Cost: nothing re-renders; the listeners are passive and exist only while the page is visible; a moving mouse is one comparison.
 */
export function usePresenceReport(sessionId: string | null): void {
  const current = useRef(sessionId);
  const lastPing = useRef(-Infinity);
  const send = useCallback((input: boolean, hello = false) => {
    if (input) { lastPing.current = Date.now(); noteInputHere(); }
    window.claude?.attention?.presence?.({
      sessionId: current.current, front: document.visibilityState === 'visible', input, ...(hello ? { hello } : {}),
    });
  }, []);

  // Changing conversation is something the person did, or something they are now looking at — but only a visible page can say so.
  // `input` stays false: a conversation can also change by itself (one closes), and the click that changed it was already reported.
  const mounted = useRef(false);
  useEffect(() => {
    current.current = sessionId;
    if (mounted.current) send(false);
    mounted.current = true;
  }, [sessionId, send]);

  useEffect(() => {
    let at = '';
    const onInput = (e: Event) => {
      if (e.type === 'pointermove') {
        // A browser reports a "move" when the page shifts under a still mouse. Only a mouse that went somewhere counts.
        const now = `${(e as PointerEvent).screenX},${(e as PointerEvent).screenY}`;
        const first = at === '';
        if (now === at) return;
        at = now;
        if (first) return;
      }
      if (Date.now() - lastPing.current >= PRESENCE_PING_MS) send(true);
    };
    let listening = false;
    const listen = (on: boolean) => {
      if (on === listening) return;
      listening = on;
      // capture: a menu that stops a key must not hide that somebody pressed it.
      for (const type of INPUTS) {
        if (on) window.addEventListener(type, onInput, { capture: true, passive: true });
        else window.removeEventListener(type, onInput, { capture: true });
      }
    };
    // Coming back to the screen counts as using it, and asks for the current lights (`hello`): the computer may have had nobody to tell.
    const onVisible = () => {
      const visible = document.visibilityState === 'visible';
      listen(visible);
      send(visible, visible);
    };
    // WHY a page that has just loaded is NOT somebody (review F3): it also loads by itself, after a crash, an update or a restart, and
    // would clear every blue light on it for an empty chair. The person's first move or touch says it.
    listen(document.visibilityState === 'visible');
    send(false, true);
    document.addEventListener('visibilitychange', onVisible);
    return () => { document.removeEventListener('visibilitychange', onVisible); listen(false); };
  }, [send]);

  // A phone that lost its line is a new screen to the computer: say everything again.
  // WHY only with a recent touch: a line that drops and returns by itself all night is nobody reading.
  useOnRemoteReconnect(() => send(document.visibilityState === 'visible' && Date.now() - lastPing.current < PRESENCE_PING_MS * 2, true));
}
