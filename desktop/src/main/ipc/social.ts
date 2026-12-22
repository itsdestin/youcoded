// social.ts — friends and presence channels. The computer's own account session only: every call carries the
// account bearer token, which never crosses to a window or a phone. Opening these to phones is a product decision.
// The operations live in social-handlers.ts.
import { IPC } from '../../shared/backend-contract';
import { getSocialOps, type SocialOps } from '../social-handlers';
import { defineChannel, type MainChannelDef } from './channel-def';

const ops = (): SocialOps => { const o = getSocialOps(); if (!o) throw new Error('friends are not ready'); return o; };

export const socialChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.SOCIAL_LOOKUP_HANDLE, kind: 'handle', desktopOnly: true, handler: ({ handle }) => ops().lookupHandle(handle) }),
  defineChannel({ name: IPC.SOCIAL_SEND_REQUEST, kind: 'handle', desktopOnly: true, handler: ({ handle }) => ops().sendRequest(handle) }),
  defineChannel({ name: IPC.SOCIAL_LIST_REQUESTS, kind: 'handle', desktopOnly: true, handler: () => ops().listRequests() }),
  defineChannel({ name: IPC.SOCIAL_ACCEPT_REQUEST, kind: 'handle', desktopOnly: true, handler: ({ id }) => ops().acceptRequest(id) }),
  defineChannel({ name: IPC.SOCIAL_DECLINE_REQUEST, kind: 'handle', desktopOnly: true, handler: ({ id }) => ops().declineRequest(id) }),
  defineChannel({ name: IPC.SOCIAL_CANCEL_REQUEST, kind: 'handle', desktopOnly: true, handler: ({ id }) => ops().cancelRequest(id) }),
  defineChannel({ name: IPC.SOCIAL_LIST_FRIENDS, kind: 'handle', desktopOnly: true, handler: () => ops().listFriends() }),
  defineChannel({ name: IPC.SOCIAL_UNFRIEND, kind: 'handle', desktopOnly: true, handler: ({ userId }) => ops().unfriend(userId) }),
  defineChannel({ name: IPC.SOCIAL_BLOCK, kind: 'handle', desktopOnly: true, handler: ({ userId }) => ops().block(userId) }),
  defineChannel({ name: IPC.SOCIAL_UNBLOCK, kind: 'handle', desktopOnly: true, handler: ({ userId }) => ops().unblock(userId) }),
  defineChannel({ name: IPC.SOCIAL_LIST_BLOCKS, kind: 'handle', desktopOnly: true, handler: () => ops().listBlocks() }),
  defineChannel({ name: IPC.SOCIAL_PRESENCE_CONNECT, kind: 'handle', desktopOnly: true, handler: (p) => ops().presenceConnect(p ?? undefined) }),
  defineChannel({ name: IPC.SOCIAL_PRESENCE_DISCONNECT, kind: 'handle', desktopOnly: true, handler: () => ops().presenceDisconnect() }),
  defineChannel({ name: IPC.SOCIAL_PRESENCE_SEND, kind: 'handle', desktopOnly: true, handler: ({ message }) => ops().presenceSend(message) }),
];
