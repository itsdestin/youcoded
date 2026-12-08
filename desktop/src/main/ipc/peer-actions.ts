// peer-actions.ts — the calls only a PAIRED DEVICE makes of the device that runs a chat (Destin, watching deck W-13: full parity), and the read of what that device offers.
// Each is a named call with a closed shape (mesh/watch/policy.ts); the running device puts in its own session id and checks every choice against its OWN lists.
// `remoteAllowed:false`: a phone has never been able to do these, and the phone-open list is Destin's to change (channel-table.ts lets a peer past that line).
import { IPC } from '../../shared/backend-contract';
import { CLAUDE_MODEL_ALIASES } from '../../shared/claude-models';
import { defineChannel } from './channel-def';
import { sessionOpsWhenReady } from './session';
import { findChannel } from './channel-table';

/** What this device can switch this chat to: the models of its own build (Claude Code chats) or its own providers (assistant chats), and the one the chat is on. */
export interface HostModels {
  provider: 'claude' | 'native';
  claudeAliases: string[];
  native: Array<{ providerId: string; modelId: string; label: string }>;
  providerLabels: Record<string, string>;
  binding: { providerId: string; modelId: string } | null;
}

export const peerActionChannels = [
  // One press of Claude Code's mode cycle (Shift+Tab), made by THIS device the way its own screen makes it. Never raw keys from the other device: it names the step, this device types it.
  defineChannel({
    name: IPC.MODE_CYCLE, kind: 'handle', peerAllowed: true, remoteAllowed: false, scope: 'session',
    handler: async ({ sessionId }, ctx) => {
      const ops = await sessionOpsWhenReady(ctx);
      const info = ops.sessionManager.getSession(sessionId);
      if (!info || info.provider === 'native' || info.provider === 'shell') return { status: 'refused' as const, reason: 'not-a-claude-chat', message: 'That chat has no mode to step through.' };
      // the window's own guard (App.cyclePermission): while a Claude Code pop-up or question holds the keyboard, Shift+Tab would go to IT, so nothing is typed
      if (ops.screens && ops.screens.queueInputBlock(sessionId) !== null) return { status: 'refused' as const, reason: 'keyboard-busy', message: 'Claude Code is waiting for an answer on the device running this chat, so the mode was not changed.' };
      if (!ops.sessionManager.sendInput(sessionId, '\x1b[Z')) return { status: 'refused' as const, reason: 'unreachable', message: 'The device running this chat could not take that.' };
      return { status: 'done' as const };
    },
  }),
  defineChannel({
    name: IPC.MODELS_AVAILABLE, kind: 'handle', peerAllowed: true, remoteAllowed: false, scope: 'session',
    handler: async ({ sessionId }, ctx): Promise<HostModels> => {
      const ops = await sessionOpsWhenReady(ctx);
      const info = ops.sessionManager.getSession(sessionId);
      const none: HostModels = { provider: 'claude', claudeAliases: [], native: [], providerLabels: {}, binding: null };
      if (!info) return none;
      if (info.provider !== 'native') return { ...none, claudeAliases: [...CLAUDE_MODEL_ALIASES] };
      // the same three reads the model picker makes on its own device (ModelPickerPopup), made HERE so the list is this device's
      const catalog = (await findChannel('provider:catalog')?.handler(undefined, ctx)) ?? [];
      const providers = (await findChannel('provider:list')?.handler(undefined, ctx)) ?? [];
      const sessions = (await ctx.runtime?.nativeHost.listAsync()) ?? [];
      const row = (sessions as Array<{ sessionId?: string; binding?: { providerId?: string; modelId?: string } }>).find((x) => x?.sessionId === sessionId);
      const providerLabels: Record<string, string> = {};
      for (const p of providers as Array<{ id?: string; label?: string }>) if (p?.id) providerLabels[p.id] = p.label ?? p.id;
      return {
        provider: 'native', claudeAliases: [], providerLabels,
        native: (catalog as Array<{ id: string; providerId: string; label?: string }>).map((m) => ({ providerId: m.providerId, modelId: m.id, label: m.label ?? m.id })),
        binding: row?.binding?.providerId && row.binding.modelId ? { providerId: row.binding.providerId, modelId: row.binding.modelId } : null,
      };
    },
  }),
];
