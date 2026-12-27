// past-chat-arriving.ts — a past chat opened while its messages are still being copied to this device: the
// "Downloading messages..." strip stays above the message box and the chat fills in by itself.
import { COPY } from '../../shared/chatsearch-refs';
import { setChatStuck } from './chat-stuck';

const latest = new Map<string, number>();

/** `read` until the chat has arrived. Any other failure, or `stillOpen` turning false, ends it with that error.
 *  WHY a timer: nothing announces that a chat's lines have landed (SessionPreviewPane asks the same way). */
export async function readOnceArrived<T>(tabId: string, read: () => Promise<T>, stillOpen: () => boolean): Promise<T> {
  // WHY numbered: a chat closed and reopened inside one wait must not leave two loops filling it.
  const mine = (latest.get(tabId) ?? 0) + 1;
  latest.set(tabId, mine);
  const current = () => latest.get(tabId) === mine && stillOpen();
  try {
    for (;;) {
      try { return await read(); } catch (e) {
        if (!(e instanceof Error && e.message === COPY.meshArriving) || !current()) throw e;
        setChatStuck(tabId, { kind: 'downloading' });
        do { await new Promise((done) => setTimeout(done, 2000)); } while (document.hidden && current());
        if (!current()) throw e;
      }
    }
  } finally {
    if (latest.get(tabId) === mine) setChatStuck(tabId, null);
  }
}
