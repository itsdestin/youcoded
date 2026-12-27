// The session-reference channels (chatsearch:resolve / read) and content search (chatsearch:search). refs-service
// is the only gate on which folders may be read, for the computer and the phone alike.
import { activeMeshUi } from '../mesh/active';
import { IPC } from '../../shared/backend-contract';
import { resolveConversations, readConversation } from '../chatsearch-index/refs-service';
import { searchConversations } from '../chatsearch-index/search-service';
import { defineChannel, type MainChannelDef } from './channel-def';

export const chatsearchChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.CHATSEARCH_RESOLVE, kind: 'handle', handler: (p) => resolveConversations(p?.shortIds) }),
  defineChannel({ name: IPC.CHATSEARCH_READ, kind: 'handle', handler: (req) => {
    // the person's other devices may hold files attached in it; reading never waits for them
    const kind = req?.provider === 'claude' ? 'claude-code' : req?.provider;
    if (kind && typeof req.id === 'string') activeMeshUi()?.readingChat?.(kind, req.id);
    return readConversation(req);
  } }),
  defineChannel({ name: IPC.CHATSEARCH_SEARCH, kind: 'handle', handler: (p) => searchConversations(p?.query) }),
];
