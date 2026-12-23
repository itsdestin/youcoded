// The two session-reference channels (chatsearch:resolve / chatsearch:read). refs-service is the only
// gate on which folders may be read, for the computer and the phone alike.
import { IPC } from '../../shared/backend-contract';
import { resolveConversations, readConversation } from '../chatsearch-index/refs-service';
import { defineChannel, type MainChannelDef } from './channel-def';

export const chatsearchChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.CHATSEARCH_RESOLVE, kind: 'handle', handler: (p) => resolveConversations(p?.shortIds) }),
  defineChannel({ name: IPC.CHATSEARCH_READ, kind: 'handle', handler: (req) => readConversation(req) }),
];
