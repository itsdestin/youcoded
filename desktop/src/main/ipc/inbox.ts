// inbox:* — the Inbox list, its snoozes, a stopped card's button and "the person is here", for the computer's windows and a phone. Answering goes through
// permission:respond (permissions.ts). The service and its `inbox:changed` push live in main/inbox/.
import { IPC } from '../../shared/backend-contract';
import { getInboxService } from '../inbox/inbox-service';
import { defineChannel, type MainChannelDef } from './channel-def';

export const inboxChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.INBOX_LIST, kind: 'handle', handler: (p) => getInboxService()?.snapshot(typeof p?.itemId === 'string' ? p.itemId : undefined) ?? { items: [], dot: false, closed: {} } }),
  defineChannel({ name: IPC.INBOX_SNOOZE, kind: 'handle', handler: (p) => getInboxService()?.snooze(String(p?.itemId ?? ''), Number(p?.until)) ?? false }),
  defineChannel({ name: IPC.INBOX_UNSNOOZE, kind: 'handle', handler: (p) => getInboxService()?.unsnooze(String(p?.itemId ?? '')) ?? false }),
  defineChannel({ name: IPC.INBOX_STOPPED_ACTION, kind: 'handle', handler: (p) => getInboxService()?.stoppedAction(String(p?.itemId ?? ''), p?.action as never) ?? false }),
  defineChannel({ name: IPC.INBOX_HERE, kind: 'handle', handler: (p) => getInboxService()?.here(p?.caughtUp === true) ?? false }),
];
