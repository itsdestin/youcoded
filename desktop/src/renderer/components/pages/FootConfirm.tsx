import React, { useState } from 'react';
import { Button, Callout } from '../ui';

/** A destructive action at the foot of a popup: a small red outlined button at the right that, pressed, turns into the same in-place
 *  "are you sure" notice in its place (words, then Keep it and the red confirm at the bottom right).
 *  WHY one shared piece (Destin, round 5: "make Stop sharing behave EXACTLY like the existing Delete page"): Page settings' Delete page
 *  drew this by hand; the Sharing page's Stop sharing / Remove from marketplace now draw it through this same piece, so the two can never
 *  differ. `children` is the question (and anything else the warning carries, like Delete page's list of automations). */
export function FootConfirm({ label, confirmLabel, onConfirm, defaultAsking = false, asking: controlled, onAskingChange, children }: {
  label: string; confirmLabel: string; onConfirm: () => void; defaultAsking?: boolean;
  /** Controlled use: something else (a row in the list above) opens the question, so there is no button of its own while it is closed. */
  asking?: boolean; onAskingChange?: (asking: boolean) => void; children: React.ReactNode;
}) {
  const [inner, setInner] = useState(defaultAsking);
  const asking = controlled ?? inner;
  const setAsking = (v: boolean) => { setInner(v); onAskingChange?.(v); };
  const ref = React.useRef<HTMLDivElement>(null);
  // WHY: the warning is taller than the button it replaces and sits at the very foot, so without this its
  // Keep it / confirm buttons open below the edge of the window.
  React.useEffect(() => { if (asking) ref.current?.scrollIntoView({ block: 'end' }); }, [asking]);
  if (!asking && controlled !== undefined) return null;
  if (!asking) return <div ref={ref} className="flex justify-end"><Button variant="danger-outline" size="sm" data-page-delete onClick={() => setAsking(true)}>{label}</Button></div>;
  return (
    <div ref={ref}><Callout tone="danger" actionsPlacement="below" data-page-delete-confirm
      actions={<><Button variant="secondary" size="sm" onClick={() => setAsking(false)}>Keep it</Button><Button variant="danger" size="sm" onClick={onConfirm}>{confirmLabel}</Button></>}>
      {children}
    </Callout></div>
  );
}
