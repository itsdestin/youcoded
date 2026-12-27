// Messages waiting for a Claude Code chat that is still on a start question: listed as "Queued" until it has started.
// Not in chat state: the computer's queue pushes replace that list, and the computer does not have these yet.
import { useMemo, useSyncExternalStore } from 'react';
import { appendDraft } from './chat-draft';
import { takeFirstMessage, type HeldMessage } from './past-chat-reader';

export const STARTING_PREFIX = 'starting:';
interface Held { sessionId: string; sendId: string; text: string; content: string; paths: string[]; timestamp: number; cancelled: boolean }
let rows: readonly Held[] = [];
const subs = new Set<() => void>();
const subscribe = (cb: () => void) => { subs.add(cb); return () => { subs.delete(cb); }; };
const set = (next: readonly Held[]) => { rows = next; for (const cb of [...subs]) cb(); };

export function holdStartingSend(m: { sessionId: string; sendId: string; text: string; content: string; paths: string[] }): { release: () => void; cancelled: () => boolean } {
  const held: Held = { ...m, timestamp: Date.now(), cancelled: false };
  set([...rows, held]);
  return { release: () => set(rows.filter((r) => r !== held)), cancelled: () => held.cancelled };
}
/** The row of a first message held for a starting chat (past-chat-reader.ts) names its tab, not a send. */
const HELD = `${STARTING_PREFIX}held:`;
export const heldRow = (tabId: string, m: HeldMessage) => ({ queueId: HELD + tabId, content: m.words, timestamp: 0, attachments: m.paths, status: 'waiting' as const });
export function cancelStartingSend(queueId: string): void {
  if (queueId.startsWith(HELD)) { takeFirstMessage(queueId.slice(HELD.length)); return; }
  for (const r of rows) if (STARTING_PREFIX + r.sendId === queueId) r.cancelled = true;
  set(rows.filter((r) => !r.cancelled));
}
// A reload or a closing window drops what is only in memory: the words go to the chat's saved draft instead.
if (typeof window !== 'undefined') window.addEventListener('pagehide', () => { for (const r of rows) appendDraft(r.sessionId, r.text, r.paths); });

export function useStartingSends(sessionId: string): Array<{ queueId: string; content: string; timestamp: number; attachments: string[]; status: 'waiting' }> {
  const all = useSyncExternalStore(subscribe, () => rows);
  return useMemo(() => all.filter((r) => r.sessionId === sessionId).map((r) => ({ queueId: STARTING_PREFIX + r.sendId, content: r.content, timestamp: r.timestamp, attachments: r.paths, status: 'waiting' as const })), [all, sessionId]);
}
