// TalkOnlyOffer.tsx — the popup that replaces the dead end when a chat's project is not on this device (owner deck mesh-sync-talk-only-offer, 2026-12-10, "one main button").
//
// It opens when "Continue here", "Move to this device" or a Resume meets the engine's `project-missing` answer. The main button, "Continue on this device", asks the engine to continue the chat here
// WITHOUT the project (it calls continueHere with talkOnly). Cancel leaves the chat exactly where it was.
//
// WHY a `secondary` slot that nothing fills yet: the owner wants a "fetch the project first" button later (not built); when it is unavailable because the other device is off, the reason belongs in a hover
// tooltip on the greyed button (the app's own Tooltip, which already handles touch), never as extra text here. The slot keeps the layout ready: main button, secondary, Cancel.
//
// Two parts: `TalkOnlyOffer` only draws (memoWhileClosed: it is mounted by screens that are mostly closed); `TalkOnlyOfferFlow` owns the call and tells its caller how it ended.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Dialog, OneJobCard, OneJobText } from '../ui';
import { memoWhileClosed } from '../memo-while-closed';
import type { MeshContinueResult, MeshFailure } from '../../../shared/mesh-devices-types';
import { talkOfferWords as W } from './mesh-words';

export const TalkOnlyOffer = memoWhileClosed(function TalkOnlyOffer({ open, busy, onContinue, onCancel, secondary }: {
  open: boolean; busy: boolean; onContinue: () => void; onCancel: () => void; secondary?: ReactNode;
}) {
  return (
    <Dialog open={open} onClose={onCancel} busy={busy} size="panel" title={W.title} screen="chat/talk-offer">
      <OneJobCard actions={(<>
        <Button variant="primary" onClick={onContinue} disabled={busy}>{W.main}</Button>
        {secondary}
        <Button variant="secondary" onClick={onCancel} disabled={busy}>{W.cancel}</Button>
      </>)}>
        <OneJobText><p>{W.lead}</p></OneJobText>
      </OneJobCard>
    </Dialog>
  );
});

/** What the caller names to continue: the chat (Resume list) or the version a watch strip shows. */
export type OfferTarget = { chatId: string; version?: undefined } | { version: string; chatId?: undefined };

/**
 * The offer with its call. `target` null = closed. On success `onStarted` hears the engine's answer (the chat is running here already, so no resume is needed); a refusal (any reason) closes the popup and goes to
 * `onFailed`, which shows it the way the caller shows every other failure. Cancel does nothing at all.
 */
export function TalkOnlyOfferFlow({ target, onClose, onStarted, onFailed, secondary }: {
  target: OfferTarget | null; onClose: () => void;
  onStarted: (r: Extract<MeshContinueResult, { ok: true }>) => void; onFailed: (f: MeshFailure) => void; secondary?: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const go = useCallback(async () => {
    if (!target) return;
    const b = window.claude?.mesh;
    setBusy(true);
    let r: MeshContinueResult;
    // WHY a thrown call is the engine's plain 'error': no cause is known, so none is named (docs/error-message-standards.md).
    try { r = b ? await b.continueHere({ ...target, talkOnly: true }) : { ok: false, failure: { reason: 'error' } }; } catch { r = { ok: false, failure: { reason: 'error' } }; }
    if (alive.current) setBusy(false);
    onClose();
    if (r.ok) onStarted(r); else onFailed(r.failure);
  }, [target, onClose, onStarted, onFailed]);
  return <TalkOnlyOffer open={!!target} busy={busy} onContinue={() => void go()} onCancel={onClose} secondary={secondary} />;
}
