// Waiting requests show one at a time: which is on show, and how many there are.
import { useState } from 'react';
import type { AskQueuePlace } from '../components/ask-card/queue-context';

export interface QueuedAsk {
  key: string;
  /** The request itself. A step's key changes when its transcript line replaces the stand-in made from the request. */
  request?: string;
  /** A computer password holds up a command that is already running, so it goes before requests still waiting. */
  urgent?: boolean;
  /** Its buttons stopped working: last, so it never holds up one that can be answered. */
  lost?: boolean;
}

export interface QueueState { order: string[]; shown: string | null; answered: number; requests: Record<string, string> }
export const EMPTY_QUEUE: QueueState = { order: [], shown: null, answered: 0, requests: {} };

/** Models may number their steps alike ("call_0"), so two helpers' requests can share a step id. */
export const askKey = (t: { toolUseId: string; specialist?: { childId: string } }): string =>
  (t.specialist ? `${t.specialist.childId}:${t.toolUseId}` : t.toolUseId);

/** The same queue under the keys its requests have now. */
function renamed(prev: QueueState, asks: readonly QueuedAsk[]): QueueState {
  const to = new Map<string, string>();
  for (const a of asks) {
    if (!a.request || prev.order.includes(a.key)) continue;
    const old = prev.order.find((k) => prev.requests[k] === a.request && !asks.some((x) => x.key === k));
    if (old) to.set(old, a.key);
  }
  if (to.size === 0) return prev;
  const now = (k: string) => to.get(k) ?? k;
  return { ...prev, order: prev.order.map(now), shown: prev.shown && now(prev.shown), requests: {} };
}

/** The next state, or the same object when nothing changed. A card on show stays while it can still be answered. */
export function advance(before: QueueState, all: readonly QueuedAsk[]): QueueState {
  // One per key: two requests under one key would never settle, and this runs while drawing.
  const asks = all.filter((a, i) => all.findIndex((b) => b.key === a.key) === i);
  const prev = renamed(before, asks);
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
  if (same && prev === before && asks.every((a) => (a.request ?? prev.requests[a.key]) === prev.requests[a.key])) return prev;
  const requests: Record<string, string> = {};
  for (const a of asks) { const id = a.request ?? prev.requests[a.key]; if (id) requests[a.key] = id; }
  return { order, shown, answered, requests };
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
    // Also when nothing waits yet: the next request can arrive a moment after the last was answered.
    const swapped = queue.shown !== null && next.shown !== renamed(queue, asks).shown;
    if (swapped || count !== place.count) setPlace({ count, readyAt: swapped ? performance.now() + SWAP_GUARD_MS : place.readyAt });
  }
  return { shown: next.shown, place };
}
