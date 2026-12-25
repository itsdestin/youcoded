// social.ts — friends and presence channels, both doors. Every call uses the account token of the backend's own session,
// which never crosses to a window or a phone.
// The operations live in social-handlers.ts.
import { IPC } from '../../shared/backend-contract';
import { getSocialOps, type SocialOps } from '../social-handlers';
import { getIncognito } from '../prefs-service';
import { defineChannel, type MainChannelDef } from './channel-def';

const ops = (): SocialOps => { const o = getSocialOps(); if (!o) throw new Error('friends are not ready'); return o; };

export const socialChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.SOCIAL_LOOKUP_HANDLE, kind: 'handle', handler: ({ handle }) => ops().lookupHandle(handle) }),
  defineChannel({ name: IPC.SOCIAL_SEND_REQUEST, kind: 'handle', handler: ({ handle }) => ops().sendRequest(handle) }),
  defineChannel({ name: IPC.SOCIAL_LIST_REQUESTS, kind: 'handle', handler: () => ops().listRequests() }),
  defineChannel({ name: IPC.SOCIAL_ACCEPT_REQUEST, kind: 'handle', handler: ({ id }) => ops().acceptRequest(id) }),
  defineChannel({ name: IPC.SOCIAL_DECLINE_REQUEST, kind: 'handle', handler: ({ id }) => ops().declineRequest(id) }),
  defineChannel({ name: IPC.SOCIAL_CANCEL_REQUEST, kind: 'handle', handler: ({ id }) => ops().cancelRequest(id) }),
  defineChannel({ name: IPC.SOCIAL_LIST_FRIENDS, kind: 'handle', handler: () => ops().listFriends() }),
  defineChannel({ name: IPC.SOCIAL_UNFRIEND, kind: 'handle', handler: ({ userId }) => ops().unfriend(userId) }),
  defineChannel({ name: IPC.SOCIAL_BLOCK, kind: 'handle', handler: ({ userId }) => ops().block(userId) }),
  defineChannel({ name: IPC.SOCIAL_UNBLOCK, kind: 'handle', handler: ({ userId }) => ops().unblock(userId) }),
  defineChannel({ name: IPC.SOCIAL_LIST_BLOCKS, kind: 'handle', handler: () => ops().listBlocks() }),
  defineChannel({ name: IPC.SOCIAL_PRESENCE_CONNECT, kind: 'handle',
    // The stored choice wins for a phone: its copy may be from before the computer went incognito.
    remotePayload: (p) => ({ hidden: p?.hidden === true || getIncognito() }),
    handler: (p) => ops().presenceConnect(p ?? undefined),
  }),
  defineChannel({ name: IPC.SOCIAL_PRESENCE_DISCONNECT, kind: 'handle',
    // One connection serves every screen, and a phone that has not read the account yet asks for this.
    remoteGuard: () => ({ ok: true as const }),
    handler: () => ops().presenceDisconnect(),
  }),
  defineChannel({ name: IPC.SOCIAL_PRESENCE_SEND, kind: 'handle', handler: ({ message }) => ops().presenceSend(message) }),
];
