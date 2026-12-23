// Whether a phone or browser can reach its computer, for the Pages screen. Same clocks as ConnectionStrip.
import { useEffect, useState } from 'react';
import { isRemoteMode } from '../../platform';
import { UNREACHABLE_AFTER_RECONNECTING_MS, UNREACHABLE_AFTER_SLOW_MS } from '../ConnectionStrip';

export function useComputerLink(): { down: boolean; unreachable: boolean } {
  const [silent, setSilent] = useState<'slow' | 'reconnecting' | null>(null);
  const [unreachable, setUnreachable] = useState(false);
  useEffect(() => {
    const off = (window as any).claude?.on?.remoteConversationStatus?.((s: { phase: string; slow?: boolean }) => {
      setSilent(!isRemoteMode() ? null : s.phase === 'reconnecting' ? 'reconnecting' : s.slow ? 'slow' : null);
    });
    return typeof off === 'function' ? off : undefined;
  }, []);
  const down = silent !== null;
  useEffect(() => {
    if (!silent) { setUnreachable(false); return undefined; }
    const t = window.setTimeout(() => setUnreachable(true), silent === 'slow' ? UNREACHABLE_AFTER_SLOW_MS : UNREACHABLE_AFTER_RECONNECTING_MS);
    return () => window.clearTimeout(t);
  }, [down]); // eslint-disable-line react-hooks/exhaustive-deps -- slow and reconnecting are one stretch of silence
  return { down, unreachable };
}
