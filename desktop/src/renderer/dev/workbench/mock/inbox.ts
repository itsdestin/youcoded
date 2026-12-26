// The practice app's Inbox: empty unless an address asks for it (`?inbox=1`), then the drawn chats.
import type { InboxBridge, InboxSnapshot } from '../../../../shared/inbox-types';
import { drawnItems, drawnSnapshot, inboxState } from '../inbox/drawing';

export function createInboxMock(): InboxBridge {
  const asked = typeof location !== 'undefined' && !!new URLSearchParams(location.search).get('inbox');
  let items = asked ? drawnItems() : [];
  const subs = new Set<(s: InboxSnapshot) => void>();
  let away = asked && inboxState() === 'away' ? { since: Date.now() - 35 * 86_400_000, back: Date.now() } : undefined;
  const snapshot = () => ({ ...drawnSnapshot(items), ...(away ? { away } : {}) });
  const tell = () => { subs.forEach((say) => say(snapshot())); return true; };
  const change = (itemId: string, snoozedUntil?: number) => {
    items = items.map((i) => (i.id === itemId ? { ...i, snoozedUntil } : i));
    return tell();
  };
  return {
    list: async () => snapshot(),
    snooze: async (itemId, until) => change(itemId, until),
    unsnooze: async (itemId) => change(itemId),
    stoppedAction: async () => true,
    here: async (caughtUp) => { if (caughtUp) { away = undefined; tell(); } return true; },
    onChanged: (cb) => { subs.add(cb); return () => { subs.delete(cb); }; },
  };
}
