// The "Other agents" block of Settings → Specialists. desktopOnly: adding a command is choosing a program this
// computer will run, so a paired phone or browser is refused.
import { IPC } from '../../shared/backend-contract';
import { defineChannel, type MainChannelCtx, type MainChannelDef } from './channel-def';

const NOT_READY = { ok: false as const, error: 'The assistant runtime isn’t connected.' };
const agents = (ctx: MainChannelCtx) => ctx.runtime?.nativeHost.linkedAgents;

export const linkedAgentsChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.LINKED_AGENTS_LIST, kind: 'handle', desktopOnly: true, handler: (_p, ctx) => agents(ctx)?.list() ?? [] }),
  defineChannel({ name: IPC.LINKED_AGENTS_SET_ENABLED, kind: 'handle', desktopOnly: true, handler: ({ id, enabled }, ctx) => agents(ctx)?.setEnabled(String(id), enabled === true) ?? NOT_READY }),
  defineChannel({ name: IPC.LINKED_AGENTS_ADD, kind: 'handle', desktopOnly: true, handler: ({ name, command }, ctx) => agents(ctx)?.add(String(name), String(command)) ?? NOT_READY }),
  defineChannel({ name: IPC.LINKED_AGENTS_REMOVE, kind: 'handle', desktopOnly: true, handler: ({ id }, ctx) => agents(ctx)?.remove(String(id)) ?? NOT_READY }),
];
