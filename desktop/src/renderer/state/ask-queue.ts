// Waiting requests show one at a time: which is on show, and how many there are.
import { useState } from 'react';
import type { AskQueuePlace } from '../components/ask-card/queue-context';

export interface QueuedAsk {
  key: string;
  /** A computer password holds up a command that is already running, so it goes before requests still waiting. */
  urgent?: boolean;
  /** Its buttons stopped working: last, so it never holds up one that can be answered. */
  lost?: boolean;
}

export interface QueueState { order: string[]; shown: string | null; answered: number }
export const EMPTY_QUEUE: QueueState = { order: [], shown: null, answered: 0 };

/** The next state, or the same object when nothing changed. A card on show stays while it can still be answered. */
export function advance(prev: QueueState, asks: readonly QueuedAsk[]): QueueState {
  const now = new Map(asks.map((a) => [a.key, a]));
  const order = prev.order.filter((k) => now.has(k));
  for (const a of asks) if (!order.includes(a.key)) order.push(a.key);
  if (order.length === 0) return prev.order.length === 0 ? prev : EMPTY_QUEUE;
  const rank = (k: string) => (now.get(k)!.lost ? 2 : now.get(k)!.urgent ? 0 : 1);
  const kept = prev.shown !== null && now.has(prev.shown) && !now.get(prev.shown)!.lost;
  // Array.sort is stable: equal ranks keep the order they arrived in.
  const shown = kept ? prev.shown : [...order].sort((a, b) => rank(a) - rank(b))[0];
  const answered = prev.answered + prev.order.filter((k) => !now.has(k)).length;
  const same = shown === prev.shown && answered === prev.answered && order.length === prev.order.length && order.every((k, i) => k === prev.order[i]);
  return same ? prev : { order, shown, answered };
}

/** A press meant for the card before must not answer the one that takes its place. */
export const SWAP_GUARD_MS = 400;

export function useAskQueue(asks: readonly QueuedAsk[]): { shown: string | null; place: AskQueuePlace } {
  const [queue, setQueue] = useState(EMPTY_QUEUE);
  const [place, setPlace] = useState<AskQueuePlace>({ readyAt: 0 });
  const next = advance(queue, asks);
  if (next !== queue) {
    setQueue(next);
    const total = next.answered + next.order.length;
    const count = next.order.length > 0 && total > 1 ? `${next.answered + 1} of ${total}` : undefined;
    const swapped = queue.shown !== null && next.shown !== null && next.shown !== queue.shown;
    if (swapped || count !== place.count) setPlace({ count, readyAt: swapped ? performance.now() + SWAP_GUARD_MS : place.readyAt });
  }
  return { shown: next.shown, place };
}
