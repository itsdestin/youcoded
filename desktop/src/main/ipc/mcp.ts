// Tool connections (Settings → Assistant settings → Connections), served to the computer's windows and a phone.
// A saved key or value is NEVER in an answer. A phone may not add, change or turn on a PROGRAM connection: that
// would choose what software runs on the computer. Sign-in opens the browser on the computer only.
import { IPC, TABLE_ERROR_FLAG } from '../../shared/backend-contract';
import { defineChannel, type MainChannelCtx, type MainChannelDef } from './channel-def';
import { reconcileMcp } from '../mcp-reconciler';
import { reportFailure } from '../report-failure';

const ON_THE_COMPUTER = 'Program connections can only be changed on the computer itself.';
const refusePhone = { ok: false, error: ON_THE_COMPUTER, [TABLE_ERROR_FLAG]: true } as const;

function connections(ctx: MainChannelCtx) {
  if (!ctx.runtime) throw new Error('Connections are not ready yet. Try again.');
  return ctx.runtime.mcpConnections;
}

/** Claude Code reads its own copy of these (mcp-reconciler.ts), so a removed key must leave it now, not at the
 *  next launch. Not awaited: a slow keyring must not hold the screen. */
function copyToClaudeCode(): void {
  void reconcileMcp().catch((cause) => reportFailure({ where: 'mcp', what: 'update Claude Code\'s copy of the connections', cause }));
}

export const mcpChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.MCP_LIST, kind: 'handle',
    handler: (_p, ctx) => connections(ctx).list(ctx.door === 'desktop'),
  }),
  defineChannel({
    name: IPC.MCP_CHECK, kind: 'handle',
    remoteGuard: ({ id }, ctx) => connections(ctx).isProgram(id) ? { state: 'unchecked', tools: [] } : undefined,
    handler: ({ id }, ctx) => connections(ctx).check(id),
  }),
  defineChannel({
    name: IPC.MCP_SAVE, kind: 'handle',
    remoteGuard: (input, ctx) => input?.kind !== 'web' || connections(ctx).isProgram(input.id) ? refusePhone : undefined,
    handler: async (input, ctx) => {
      const saved = await connections(ctx).save(input);
      copyToClaudeCode();
      return saved;
    },
  }),
  defineChannel({
    name: IPC.MCP_SET_ENABLED, kind: 'handle',
    remoteGuard: ({ id }, ctx) => connections(ctx).isProgram(id) ? refusePhone : undefined,
    handler: async ({ id, enabled }, ctx) => {
      await connections(ctx).setEnabled(id, enabled);
      copyToClaudeCode();
      return true as const;
    },
  }),
  defineChannel({
    name: IPC.MCP_REMOVE, kind: 'handle',
    remoteGuard: ({ id }, ctx) => connections(ctx).isProgram(id) ? refusePhone : undefined,
    handler: async ({ id }, ctx) => {
      await connections(ctx).remove(id);
      copyToClaudeCode();
      return true as const;
    },
  }),
  defineChannel({
    name: IPC.MCP_SIGN_IN, kind: 'handle', remoteAllowed: false, refusal: { kind: 'reply', payload: false },
    handler: ({ id }, ctx) => connections(ctx).signIn(id),
  }),
  defineChannel({ name: IPC.MCP_CANCEL_SIGN_IN, kind: 'handle', handler: (_p, ctx) => ctx.runtime?.mcpConnections.cancelSignIn() ?? false }),
  defineChannel({
    name: IPC.MCP_SIGN_OUT, kind: 'handle',
    handler: async ({ id }, ctx) => { await connections(ctx).signOut(id); return true as const; },
  }),
  defineChannel({ name: IPC.MCP_SIGN_IN_STATUS, kind: 'handle', handler: (_p, ctx) => ctx.runtime?.mcpConnections.signInStatus() ?? { state: 'idle' as const } }),
];
