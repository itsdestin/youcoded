// The "may have been charged" line, shared by a picture or video that failed after the request left and by a video
// job that ended without a verdict.
import { useCallback, useState } from 'react';
import { Button } from '../ui';
import { canClearUnconfirmed, clearUnconfirmedCharge } from './media-actions';
import type { MaybeCharged } from './media-result';

// The line is rebuilt from the chat's own record, which clearing does not change: the device remembers what it cleared.
const CLEARED_KEY = 'youcoded-cleared-charges';
const CLEARED_KEEP = 200;
function clearedIds(): string[] {
  // benign: no storage or an unreadable list only means a cleared line may show again
  try { const v = JSON.parse(localStorage.getItem(CLEARED_KEY) ?? '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}
function rememberCleared(id: string): void {
  // benign: as above
  try { localStorage.setItem(CLEARED_KEY, JSON.stringify([...clearedIds().filter((x) => x !== id), id].slice(-CLEARED_KEEP))); } catch {}
}

/** Says so, with Clear. Clear exists only when main can clear that charge. */
export function MaybeChargedLine({ sessionId, mc }: { sessionId: string; mc: MaybeCharged }) {
  const [cleared, setCleared] = useState(() => !!mc.chargeId && clearedIds().includes(mc.chargeId));
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const clear = useCallback(async () => {
    if (!mc.chargeId) return;
    setBusy(true); setFailed(false);
    const r = await clearUnconfirmedCharge(sessionId, mc.chargeId);
    setBusy(false);
    // 'gone' counts as cleared: someone else did it. Anything else is a real failure.
    if (r === 'failed') setFailed(true); else { rememberCleared(mc.chargeId); setCleared(true); }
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
