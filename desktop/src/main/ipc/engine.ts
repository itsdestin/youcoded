// The local llama.cpp engine (EngineCard), one entry each for both doors. Pushes are not here: the emitters in
// ipc-handlers.ts send them to every window and phone.
import { IPC } from '../../shared/backend-contract';
import { prepareRunInTerminal, shellDisplayName } from '../session-manager';
import { nodeRefusal } from '../prerequisite-installer';
import { enginePrereqs } from '../engine/rocm-prereqs';
import { log } from '../logger';
import { defineChannel, type MainChannelCtx, type MainChannelDef } from './channel-def';
import { sessionOpsWhenReady } from './session';

/** The status the moment a change was SAVED (the caller needs no second round-trip), or null with no runtime. */
const statusOf = (ctx: MainChannelCtx) => ctx.runtime?.engineManager.status() ?? null;

export const engineChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.ENGINE_STATUS, kind: 'handle', handler: (_p, ctx) => statusOf(ctx) }),
  defineChannel({ name: IPC.ENGINE_INSTALL, kind: 'handle', handler: async (_p, ctx) => { await ctx.runtime?.engineManager.install(); return statusOf(ctx); } }),
  defineChannel({ name: IPC.ENGINE_RESTART, kind: 'handle', handler: async (_p, ctx) => { await ctx.runtime?.engineManager.restart(); return statusOf(ctx); } }),
  defineChannel({ name: IPC.ENGINE_SET_BACKEND, kind: 'handle', handler: async ({ backend }, ctx) => { await ctx.runtime?.engineManager.setBackend(backend as any); return statusOf(ctx); } }),
  defineChannel({ name: IPC.ENGINE_SET_CONTEXT, kind: 'handle', handler: async ({ contextSize }, ctx) => { await ctx.runtime?.engineManager.setContext(contextSize); return statusOf(ctx); } }),
  // The payload is the patch. The status is as of SAVE; `configApplyPending` says if the engine has it yet.
  defineChannel({ name: IPC.ENGINE_SET_CONFIG, kind: 'handle', handler: async (patch, ctx) => { await ctx.runtime?.engineManager.setConfig(patch ?? {}); return statusOf(ctx); } }),
  // TYPES the command onto a new shell prompt; the user presses Enter. Security: prepareRunInTerminal refuses
  // control characters (a `\r` would run it unattended), for network callers too.
  defineChannel({
    name: IPC.ENGINE_RUN_IN_TERMINAL, kind: 'handle',
    handler: async ({ command }, ctx) => {
      const checked = prepareRunInTerminal(command);
      // A terminal session needs Node (the PTY worker), which setup does not install for everyone.
      const refusal = await nodeRefusal('to open a terminal');
      if (refusal) throw new Error(refusal);
      const ops = await sessionOpsWhenReady(ctx);
      // The folder: the newest live session of THIS window; a phone has no window, so the newest on the computer.
      // With none at all, createSession falls back to the home folder.
      const registry = ops.windowRegistry;
      const ids = ctx.door === 'desktop' && ctx.windowId != null && registry
        ? registry.sessionsForWindow(ctx.windowId).map((sid) => ops.sessionManager.getSession(sid))
        : ops.sessionManager.listSessions();
      let cwd = '';
      for (const s of ids) if (s && s.status !== 'destroyed') cwd = s.cwd;
      const info = ops.sessionManager.createSession({
        name: shellDisplayName(checked.shell), cwd, skipPermissions: false, provider: 'shell',
        initialCommand: checked.command,
        // Proof the command went through the validator: createSession refuses a shell session without it.
        shellToken: checked.shellToken,
      });
      // As session:create does: register an owner now, or it appears in the FIRST window. A buddy cannot
      // own a session, so its leader takes it.
      if (ctx.door === 'desktop' && ctx.windowId != null && registry) {
        let targetId = ctx.windowId;
        if (registry.getKind(ctx.windowId) === 'buddy') {
          const leader = registry.getLeaderId();
          if (leader != null) targetId = leader;
        }
        try { registry.assignSession(info.id, targetId); }
        catch (e) { log('WARN', 'IPC', 'assignSession failed for the shell session', { error: String(e) }); }
      }
      return { sessionId: info.id };
    },
  }),
  defineChannel({ name: IPC.ENGINE_SETTINGS_FACTS, kind: 'handle', handler: (_p, ctx) => ctx.runtime ? ctx.runtime.engineManager.engineSettingsFacts() : null }),
  // `refresh: true`: a cached answer after "Check again" would strand the user in the set-up box.
  defineChannel({ name: IPC.ENGINE_PREREQS, kind: 'handle', handler: ({ backend }) => enginePrereqs(backend, { refresh: true }) }),
  defineChannel({ name: IPC.ENGINE_MODELS, kind: 'handle', handler: (_p, ctx) => ctx.runtime ? ctx.runtime.engineManager.liveModels() : [] }),
];
