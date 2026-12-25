// The practice app's Inbox: empty unless an address asks for it (`?inbox=1`), then the drawn chats.
import type { InboxBridge, InboxSnapshot } from '../../../../shared/inbox-types';
import { drawnItems, drawnSnapshot } from '../inbox/drawing';

export function createInboxMock(): InboxBridge {
  const asked = typeof location !== 'undefined' && !!new URLSearchParams(location.search).get('inbox');
  let items = asked ? drawnItems() : [];
  const subs = new Set<(s: InboxSnapshot) => void>();
  const change = (itemId: string, snoozedUntil?: number) => {
    items = items.map((i) => (i.id === itemId ? { ...i, snoozedUntil } : i));
    subs.forEach((say) => say(drawnSnapshot(items)));
    return true;
  };
  return {
    list: async () => drawnSnapshot(items),
    snooze: async (itemId, until) => change(itemId, until),
    unsnooze: async (itemId) => change(itemId),
    stoppedAction: async () => true,
    onChanged: (cb) => { subs.add(cb); return () => { subs.delete(cb); }; },
  };
}
