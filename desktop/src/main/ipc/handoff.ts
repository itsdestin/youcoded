// handoff:* — moving a conversation to this computer. An attempt is OWNED by the window or phone
// that began it and is cancelled when that goes away (cancelOwner).
import { IPC } from '../../shared/backend-contract';
import type { createHandoffTransport } from '../conversations/handoff-transport';
import { defineChannel, type MainChannelCtx, type MainChannelDef } from './channel-def';

let route: ReturnType<typeof createHandoffTransport> | undefined;
/** Called by registerIpcHandlers once the attempt controller exists. */
export function bindHandoffRoute(next: ReturnType<typeof createHandoffTransport> | undefined): void { route = next; }

/** These strings are what cancelOwner is keyed by. */
const ownerOf = (ctx: MainChannelCtx) => ctx.door === 'remote' ? `remote:${ctx.clientId}` : `window:${ctx.windowId}`;

function run(action: string) {
  return (payload: unknown, ctx: MainChannelCtx) => {
    if (!route) throw new Error('Handoff attempts are unavailable.');
    return route(ownerOf(ctx), action, payload);
  };
}

/** The phone's page turns {ok:false} back into a rejection (REJECT_ON_NOT_OK). */
const phoneFailure = (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : 'Handoff request failed.' });

const handoff = (name: typeof IPC.HANDOFF_BEGIN | typeof IPC.HANDOFF_STATUS | typeof IPC.HANDOFF_WAIT | typeof IPC.HANDOFF_RETRY
  | typeof IPC.HANDOFF_SAVED_COPY | typeof IPC.HANDOFF_FORCE | typeof IPC.HANDOFF_CANCEL) =>
  defineChannel({ name, kind: 'handle', handler: run(name.slice('handoff:'.length)) as any, remoteOnError: phoneFailure });

export const handoffChannels: MainChannelDef[] = [
  handoff(IPC.HANDOFF_BEGIN), handoff(IPC.HANDOFF_STATUS), handoff(IPC.HANDOFF_WAIT), handoff(IPC.HANDOFF_RETRY),
  handoff(IPC.HANDOFF_SAVED_COPY), handoff(IPC.HANDOFF_FORCE), handoff(IPC.HANDOFF_CANCEL),
];
