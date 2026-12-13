// The "may have been charged" line (card #267, design deck row maybe-charged). Shared by a picture or video that failed after the request left and by a video job
// that ended without a verdict.
import { useCallback, useState } from 'react';
import { Button } from '../ui';
import { canClearUnconfirmed, clearUnconfirmedCharge } from './media-actions';
import type { MaybeCharged } from './media-result';

/** The "may have been charged" line. FIXED-BY-DECK (maybe-charged): says so, with Clear. Clear exists only when main can clear that charge. */
export function MaybeChargedLine({ sessionId, mc }: { sessionId: string; mc: MaybeCharged }) {
  const [cleared, setCleared] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const clear = useCallback(async () => {
    if (!mc.chargeId) return;
    setBusy(true); setFailed(false);
    const r = await clearUnconfirmedCharge(sessionId, mc.chargeId);
    setBusy(false);
    // WHY 'gone' counts as cleared: someone else already cleared it, which is the result asked for. Anything else is a real failure, said so.
    if (r === 'failed') setFailed(true); else setCleared(true);
  }, [sessionId, mc.chargeId]);
  if (cleared) return null;
  return (
    <div className="mt-2 text-2xs text-fg-muted" role="status">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1">May have been charged — check your {mc.service ?? 'service'} account.</span>
        {mc.chargeId && canClearUnconfirmed() && <Button variant="secondary" size="sm" disabled={busy} onClick={() => void clear()}>Clear</Button>}
      </div>
      {/* Own line, so a phone's narrow row is not squeezed. */}
      {failed && <p className="mt-1">Couldn’t clear it, try again.</p>}
    </div>
  );
}
