// The session-reference channels (chatsearch:resolve / read) and content search (chatsearch:search). refs-service
// is the only gate on which folders may be read, for the computer and the phone alike.
import { IPC } from '../../shared/backend-contract';
import { resolveConversations, readConversation } from '../chatsearch-index/refs-service';
import { searchConversations } from '../chatsearch-index/search-service';
import { defineChannel, type MainChannelDef } from './channel-def';

export const chatsearchChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.CHATSEARCH_RESOLVE, kind: 'handle', handler: (p) => resolveConversations(p?.shortIds) }),
  defineChannel({ name: IPC.CHATSEARCH_READ, kind: 'handle', handler: (req) => readConversation(req) }),
  defineChannel({ name: IPC.CHATSEARCH_SEARCH, kind: 'handle', handler: (p) => searchConversations(p?.query) }),
];
