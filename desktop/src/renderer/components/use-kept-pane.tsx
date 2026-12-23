// One side pane that moves between places (each chat's frame, the terminal view's slot) without being
// remounted. A plain element handed from one parent to another is a new component to React, which
// threw away the game being played on every chat or view switch.
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/** Where the pane is shown now: adopts the host element. */
function PaneSlot({ host }: { host: HTMLElement }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    el.appendChild(host);
    // Only if it is still ours: the next slot may have taken it already.
    return () => { if (host.parentNode === el) el.removeChild(host); };
  }, [host]);
  return <div ref={ref} className="contents" />;
}

/** `portal` goes anywhere that stays mounted; `slot` goes wherever the pane is shown. Both null without a pane. */
export function useKeptPane(pane: ReactNode): { slot: ReactNode; portal: ReactNode } {
  const [host] = useState(() => {
    const el = document.createElement('div');
    el.className = 'contents'; // the pane lays out as if it sat in the slot itself
    return el;
  });
  const slot = useMemo(() => <PaneSlot host={host} />, [host]);
  return pane ? { slot, portal: createPortal(pane, host) } : { slot: null, portal: null };
}
