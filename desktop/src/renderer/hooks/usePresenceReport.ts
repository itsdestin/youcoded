import { useCallback, useEffect, useRef } from 'react';
import { useOnRemoteReconnect } from './useOnRemoteReconnect';

/** Presence pings at most this often; the computer forgets after three minutes. */
export const PRESENCE_PING_MS = 10_000;
// No 'scroll': the chat scrolls itself while streaming.
const INPUTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'touchmove'] as const;

/** Reports which conversation is in front and that the person is using it; the computer decides what counts as read
*  (main/reply-attention.ts). Null when none can be read. Passive listeners, only while visible. */
export function usePresenceReport(sessionId: string | null): void {
  const current = useRef(sessionId);
  const lastPing = useRef(-Infinity);
  const send = useCallback((input: boolean, hello = false) => {
    if (input) lastPing.current = Date.now();
    window.claude?.attention?.presence?.({
      sessionId: current.current, front: document.visibilityState === 'visible', input, ...(hello ? { hello } : {}),
    });
  }, []);

  // A conversation change is reported only by a visible page, with `input` false (it can change by itself).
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
        // Browsers report a "move" when the page shifts under a still mouse.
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
      // capture: a menu that stops a key must not hide the press.
      for (const type of INPUTS) {
        if (on) window.addEventListener(type, onInput, { capture: true, passive: true });
        else window.removeEventListener(type, onInput, { capture: true });
      }
    };
    // Coming back counts as use, and asks for current lights (`hello`).
    const onVisible = () => {
      const visible = document.visibilityState === 'visible';
      listen(visible);
      send(visible, visible);
    };
    // A just-loaded page is not somebody: it also loads after a crash or update.
    listen(document.visibilityState === 'visible');
    send(false, true);
    document.addEventListener('visibilitychange', onVisible);
    return () => { document.removeEventListener('visibilitychange', onVisible); listen(false); };
  }, [send]);

  // A reconnecting phone is a new screen; say it all again, but only after a recent touch.
  useOnRemoteReconnect(() => send(document.visibilityState === 'visible' && Date.now() - lastPing.current < PRESENCE_PING_MS * 2, true));
}
