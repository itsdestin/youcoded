// The box a waiting card's buttons live in, for keyboard and screen-reader users: it names the question the bare
// "Yes" and "No" belong to, and after an answer given from the keyboard it puts focus back in the message box.
import React, { useLayoutEffect, useRef } from 'react';

export function ApprovalGroup({ label, sessionId, children }: { label: string; sessionId?: string; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  // Keyboard only: focusing the box after a tap would raise a phone's on-screen keyboard.
  const byKey = useRef(false);
  useLayoutEffect(() => {
    const root = ref.current;
    return () => {
      if (!byKey.current || !sessionId) return;
      // Next tick: the card is gone and focus has fallen to the page.
      setTimeout(() => {
        const at = document.activeElement;
        if (at && at !== document.body && !root?.contains(at)) return;
        document.querySelector<HTMLElement>(`textarea.input-bar-textarea[data-chat="${CSS.escape(sessionId)}"]`)?.focus({ preventScroll: true });
      }, 0);
    };
  }, [sessionId]);
  return (
    <div
      ref={ref}
      role="group"
      aria-label={label}
      // detail 0 = a click made by Enter or Space (or a screen reader), not by a pointer.
      onClickCapture={(e) => { if (e.detail === 0) byKey.current = true; }}
    >
      {children}
    </div>
  );
}
