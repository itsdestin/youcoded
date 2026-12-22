// Before a window closes, its editors flush their newest edits to the recovery journal (they stream about once a
// second). The answer travels behind the edits on the same pipe. Capped at 1.5 s. Not a save.
import { officeIpc } from '../ipc/office';

export const OFFICE_JOURNAL_REQUEST = 'office:journal-request';
export const OFFICE_JOURNAL_DONE = 'office:journal-done';
const JOURNAL_SYNC_CAP_MS = 1_500;

interface SyncTarget { id: number; send(channel: string, ...args: unknown[]): void; isDestroyed(): boolean }
interface SyncIpc {
  on(channel: string, l: (e: unknown, ...args: unknown[]) => void): unknown;
  off(channel: string, l: (e: unknown, ...args: unknown[]) => void): unknown;
}

let seq = 0;
/** Never rejects. */
export function syncJournals(target: SyncTarget, ipc: SyncIpc = officeIpc, capMs = JOURNAL_SYNC_CAP_MS): Promise<void> {
  if (target.isDestroyed()) return Promise.resolve();
  const id = `journal-${++seq}`;
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (e: unknown, answer: unknown) => {
      const sender = (e as { sender?: { id?: unknown } } | null)?.sender;
      if (answer !== id || sender?.id !== target.id) return;
      finish();
    };
    const finish = () => { clearTimeout(timer); ipc.off(OFFICE_JOURNAL_DONE, done); resolve(); };
    ipc.on(OFFICE_JOURNAL_DONE, done);
    timer = setTimeout(finish, capMs);
    try { target.send(OFFICE_JOURNAL_REQUEST, id); } catch { finish(); }
  });
}
