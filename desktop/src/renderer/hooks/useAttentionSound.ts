import { useEffect, useRef } from 'react';
import type { SessionSummary } from '../../shared/session-summary-types';
import { playSound } from '../utils/sounds';
import { playSoundOncePerBurst } from '../utils/sound-burst';

/**
 * The 'attention' sound: once for every card that halts one of THIS window's sessions, also while that conversation is open, and also for a
 * second card in a conversation that is already red (card #232, deck e1-S-4).
 *
 * WHY the computer's count of cards (`alerts`) and not the colour: a red light that stays red says nothing about a second card. An older
 * computer sends no count, so there the colour turning red is all there is.
 *
 * WHY `oncePerBurst` (phone only): on a reconnect several sessions can already be waiting; together they sound once.
 *
 * WHY it walks `sessions` rather than the whole map (2026-09-07): sessionStatuses also contains sessions OTHER windows own;
 * chiming on those would play the same alert once per open window on top of the owner's own chime.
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
      // Waiting NOW: a card that was answered before this screen heard of it is no news. The first count after a red this screen worked out by
      // itself is that same card, already heard.
      if (alerts !== undefined) raised ||= (summary!.awaitingCount > 0 || summary!.attention === 'stalled') && alerts > (was?.alerts ?? (was?.color === 'red' ? alerts : 0));
      else raised ||= color === 'red' && was?.color !== 'red';
    }
    prevRef.current = next;
    if (!raised) return;
    if (oncePerBurst) playSoundOncePerBurst('attention'); else playSound('attention');
  }, [statuses, sessions, oncePerBurst, summaries]);
}
