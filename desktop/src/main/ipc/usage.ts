// The usage view's two reads. Computer only (card #231: desktop only; a phone keeps its website links).
import { IPC } from '../../shared/backend-contract';
import { defineChannel, type MainChannelDef } from './channel-def';

export const usageChannels: MainChannelDef[] = [
  // Throws when the totals cannot be read, which the view shows with a Try again.
  defineChannel({
    name: IPC.USAGE_HISTORY, kind: 'handle', desktopOnly: true, refusal: { kind: 'reply', payload: null },
    handler: (_p, ctx) => ctx.runtime?.usage?.history() ?? null,
  }),
  defineChannel({
    name: IPC.USAGE_ACCOUNTS, kind: 'handle', desktopOnly: true, refusal: { kind: 'reply', payload: null },
    handler: (_p, ctx) => ctx.runtime?.usage?.accounts() ?? null,
  }),
];
