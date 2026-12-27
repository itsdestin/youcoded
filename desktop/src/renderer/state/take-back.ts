import type { QueuedItem } from '../../shared/session-live-types';
import { putWordsBack } from './submit-outgoing';
import { reportFailure } from '../utils/report-failure';

// The words a Stop hands back. The computer keeps a stopped message in its queue (row `takenBack`), and the ONE window that
// sent it puts the words in its message box, then removes the row.
// WHY one named window: a shared record that two windows read and then write could put the words back twice (a browser
// gives no lock that works everywhere, including a phone on plain http). The window's own name lives in sessionStorage
// (one per window, kept across its reload); what was returned lives in localStorage, so a restart does not forget it.
// A sender that never returns, or cannot record what it did, leaves the row in the strip, where anyone can edit or remove it.
const KEY = 'youcoded:my-queue-sends';
const WINDOW_KEY = 'youcoded:window';
const KEEP = 50;
/** A removal refused while a move is being decided is asked again this often, this many times (two minutes). */
const RETRY_MS = 2000;
const RETRIES = 60;
type Mine = { id: string; owner: string; text: string; paths: string[]; returned?: true };

function read(): Mine[] {
  try { const v = JSON.parse(localStorage.getItem(KEY) ?? '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}
function write(list: Mine[]): boolean {
  try { localStorage.setItem(KEY, JSON.stringify(list.slice(-KEEP))); return true; } catch { return false; }
}

function windowName(): string {
  let name = sessionStorage.getItem(WINDOW_KEY);
  if (!name) sessionStorage.setItem(WINDOW_KEY, (name = Math.random().toString(36).slice(2)));
  return name;
}

export function rememberMySend(id: string, text: string, paths: readonly string[]): void {
  try { write([...read().filter((m) => m.id !== id), { id, owner: windowName(), text, paths: [...paths] }]); }
  // WHY reported: without this record the message stays in the waiting strip instead of coming back to the box
  catch (cause) { reportFailure({ what: 'keep a note of the message you sent', cause, where: 'take-back.rememberMySend', show: 'log-only' }); }
}

const removing = new Set<string>();

function removeRow(sessionId: string, itemId: string, left = RETRIES): void {
  const action = window.claude.session.queue?.action;
  if (!action) return;
  removing.add(itemId);
  const again = () => {
    if (left > 0) setTimeout(() => removeRow(sessionId, itemId, left - 1), RETRY_MS);
    else removing.delete(itemId); // the next announcement of the row starts over
  };
  void action(sessionId, { kind: 'remove', itemId }).then((r) => {
    // only a refusal that says "not now" (a move is being decided) is worth asking again; "gone already" is not
    if (r?.status !== 'done' && (r as { retryable?: boolean } | undefined)?.retryable) again(); else removing.delete(itemId);
  }, again);
}

export function takeBackStopped(sessionId: string, queue: readonly QueuedItem[]): void {
  for (const row of queue) {
    if (!row.takenBack || !row.sendId) continue;
    const list = read();
    const mine = list.find((m) => m.id === row.sendId);
    if (!mine) continue;
    if (!mine.returned) {
      if (mine.owner !== sessionStorage.getItem(WINDOW_KEY)) continue;
      // WHY recorded BEFORE the words go back, and nothing happens if it cannot be: they go back once or not at all.
      mine.returned = true;
      if (!write(list)) continue;
      putWordsBack({ sessionId, text: mine.text, paths: mine.paths });
    }
    if (!removing.has(row.queueId)) removeRow(sessionId, row.queueId);
  }
}
