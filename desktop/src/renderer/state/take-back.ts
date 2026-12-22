import type { QueuedItem } from '../../shared/session-live-types';
import { putWordsBack } from './submit-outgoing';

// The words a Stop hands back. The computer keeps a stopped message in its queue (row `takenBack`), and the ONE screen that
// sent it puts the words in its message box, then removes the row. WHY a saved record (review F1): which screen sent it must
// survive a reload and a dropped connection, and every other screen must leave the row alone. A sender that never returns
// leaves the row in the strip, where anyone can edit or remove it.
const KEY = 'youcoded:my-queue-sends';
const KEEP = 50;
type Mine = { id: string; text: string; paths: string[]; returned?: true };

function read(): Mine[] {
  try { const v = JSON.parse(localStorage.getItem(KEY) ?? '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}
function write(list: Mine[]): void {
  try { localStorage.setItem(KEY, JSON.stringify(list.slice(-KEEP))); } catch { /* storage full: the row simply stays in the strip */ }
}

export function rememberMySend(id: string, text: string, paths: readonly string[]): void {
  write([...read().filter((m) => m.id !== id), { id, text, paths: [...paths] }]);
}

const removing = new Set<string>();

export function takeBackStopped(sessionId: string, queue: readonly QueuedItem[]): void {
  for (const row of queue) {
    if (!row.takenBack || !row.sendId) continue;
    const list = read();
    const mine = list.find((m) => m.id === row.sendId);
    if (!mine) continue;
    if (!mine.returned) {
      // WHY marked before the remove: the words go back once, however many times the row is announced (several windows share this record).
      mine.returned = true; write(list);
      putWordsBack({ sessionId, text: mine.text, paths: mine.paths });
    }
    const action = window.claude.session.queue?.action;
    if (!action || removing.has(row.queueId)) continue;
    removing.add(row.queueId);
    // A lost answer is harmless: a row still listed is removed again the next time it is announced.
    void action(sessionId, { kind: 'remove', itemId: row.queueId }).catch(() => {}).finally(() => removing.delete(row.queueId));
  }
}
