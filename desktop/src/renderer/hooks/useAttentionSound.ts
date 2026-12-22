import { useEffect, useRef } from 'react';
import type { SessionSummary } from '../../shared/session-summary-types';
import { playSound } from '../utils/sounds';
import { playSoundOncePerBurst } from '../utils/sound-burst';

/**
* The 'attention' sound: once per card halting one of THIS window's sessions, even a second card on an already-red one (the
* computer's `alerts` count; an older computer has only the colour). `oncePerBurst`: several on reconnect sound once. Walks
* `sessions`: statuses also hold other windows' chats.
*/
export function useAttentionSound(
  sessions: ReadonlyArray<{ id: string }>,
  statuses: ReadonlyMap<string, string>,
  oncePerBurst: boolean,
  summaries: Readonly<Record<string, SessionSummary>> | null,
): void {
  const prevRef = useRef<Map<string, { color?: string; alerts?: number }>>(new Map());
  useEffect(() => {
    const prev = prevRef.current;
    const next = new Map<string, { color?: string; alerts?: number }>();
    let raised = false;
    for (const s of sessions) {
      const color = statuses.get(s.id);
      const summary = summaries?.[s.id];
      const alerts = summary?.alerts;
      const was = prev.get(s.id);
      next.set(s.id, { color, alerts: alerts ?? was?.alerts });
      // Waiting NOW only, and not the card already heard when this screen first saw red.
      if (alerts !== undefined) raised ||= (summary!.awaitingCount > 0 || summary!.attention === 'stalled') && alerts > (was?.alerts ?? (was?.color === 'red' ? alerts : 0));
      else raised ||= color === 'red' && was?.color !== 'red';
    }
    prevRef.current = next;
    if (!raised) return;
    if (oncePerBurst) playSoundOncePerBurst('attention'); else playSound('attention');
  }, [statuses, sessions, oncePerBurst, summaries]);
}
