// peer-actions.ts — the calls only a PAIRED DEVICE makes of the device that runs a chat (Destin, watching deck W-13: full parity), and the read of what that device offers.
// Each is a named call with a closed shape (mesh/watch/policy.ts); the running device puts in its own session id and checks every choice against its OWN lists.
// `remoteAllowed:false`: a phone has never been able to do these, and the phone-open list is Destin's to change (channel-table.ts lets a peer past that line).
import { isClaudeCode } from '../../shared/session-capabilities';
import { IPC } from '../../shared/backend-contract';
import { claudeModels, noModels, nativeModels, type HostModels, type HostModes, antigravityModels } from '../host-models';
import { defineChannel } from './channel-def';
import { sessionOpsWhenReady } from './session';
import { meshMoveHold, movingWords } from './watched';
import { findChannel } from './channel-table';
import { byKind, meshKindOf } from '../../shared/mesh-chat-kind';
import { isPrintableKey, terminalKeyBytes } from '../../shared/terminal-keys';
import { terminalInputHold } from '../terminal-input-hold';

export type { HostModels } from '../host-models';

const DRAFT_REFUSED = { status: 'refused' as const, reason: 'draft-in-terminal', message: 'Something is already typed in the message box on the device running this chat, so nothing was changed.' };

/** More presses than a held arrow key sends; past it something other than a person is pressing. */
const KEYS_PER_SECOND = 30;
const pressed = new Map<string, number[]>();
function overRate(sessionId: string, now: number): boolean {
  const recent = (pressed.get(sessionId) ?? []).filter((t) => now - t < 1000);
  if (recent.length < KEYS_PER_SECOND) recent.push(now); else return true;
  pressed.set(sessionId, recent);
  return false;
}

const keyRefused = (reason: string, message: string) => ({ status: 'refused' as const, reason, message });

export const peerActionChannels = [
  // One key pressed in a watched chat's terminal. A permission question open HERE refuses every key, judged when the key arrives, so a late press can never approve something its sender had not seen.
  defineChannel({
    name: IPC.TERMINAL_KEY, kind: 'handle', peerAllowed: true, remoteAllowed: false, scope: 'session', watched: 'watch-call',
    holdWhileMoving: { answer: (held) => keyRefused('moving', movingWords(held)) },
    handler: async ({ sessionId, key }, ctx) => {
      const ops = await sessionOpsWhenReady(ctx);
      const bytes = terminalKeyBytes(key);
      const info = ops.sessionManager.getSession(sessionId);
      // only Claude Code's screen is read for questions; without that reading no key is safe to press
      if (!bytes || !info || !isClaudeCode(info.provider) || !ops.screens) return keyRefused('not-a-claude-chat', 'This chat\'s terminal can only be used on the device running it.');
      // WHY the wait, and every check after it: a question already printed but not yet read must count. A screen that keeps changing gets no key.
      for (let i = 0; i < 3; i++) { await ops.screens.flush(sessionId); if (!ops.screens.unread(sessionId)) break; }
      if (ops.screens.unread(sessionId)) return keyRefused('busy', 'The device running this chat could not take that.');
      // WHY refused and not queued: a key kept back would be typed later, onto a screen nobody checked it against
      if (terminalInputHold.holds(sessionId)) return keyRefused('busy', 'The device running this chat could not take that.');
      const moving = meshMoveHold(sessionId);
      if (moving) return keyRefused('moving', movingWords(moving));
      const target = ops.screens.keyTarget(sessionId);
      if (target === 'question') return keyRefused('question', 'Claude Code is waiting for an answer. Answer it on its card.');
      if (target === 'no-screen') return keyRefused('unreachable', 'The device running this chat could not take that.');
      // words go through the message box; a single character is only a menu's letter or number
      if (isPrintableKey(key) && target !== 'menu') return keyRefused('not-a-menu', 'Type in the message box.');
      if (overRate(sessionId, Date.now())) return keyRefused('too-fast', 'Keys are arriving too fast.');
      if (!ops.sessionManager.getSession(sessionId)) return keyRefused('unreachable', 'The device running this chat could not take that.');
      // the same code as a key typed at this computer, so everything that follows typing here follows this too
      findChannel(IPC.SESSION_INPUT)!.handler({ sessionId, text: bytes } as never, ctx);
      return { status: 'done' as const };
    },
  }),
  // One press of Claude Code's mode cycle (Shift+Tab), made by THIS device the way its own screen makes it. Never raw keys from the other device: it names the step, this device types it.
  defineChannel({
    name: IPC.MODE_CYCLE, kind: 'handle', peerAllowed: true, remoteAllowed: false, scope: 'session', watched: 'watch-call',
    holdWhileMoving: { answer: (to) => ({ status: 'refused' as const, reason: 'moving', message: movingWords(to) }) },
    handler: async ({ sessionId }, ctx) => {
      const ops = await sessionOpsWhenReady(ctx);
      const info = ops.sessionManager.getSession(sessionId);
      // WHY a positive test: "not the assistant, not a shell" let an Antigravity chat take Claude Code's keystrokes
      if (!info || !isClaudeCode(info.provider)) return { status: 'refused' as const, reason: 'not-a-claude-chat', message: 'That chat has no mode to step through.' };
      // the window's own guard (App.cyclePermission): while a Claude Code pop-up or question holds the keyboard, Shift+Tab would go to IT, so nothing is typed
      if (ops.screens && ops.screens.queueInputBlock(sessionId) !== null) return { status: 'refused' as const, reason: 'keyboard-busy', message: 'Claude Code is waiting for an answer on the device running this chat, so the mode was not changed.' };
      // A half-typed draft in this device's terminal would get the command appended and submitted: refuse (the prompt answerer's own "draft-in-terminal" rule).
      if (ops.screens && ops.screens.boxDraft(sessionId) !== '') return DRAFT_REFUSED;
      if (!ops.sessionManager.sendInput(sessionId, '\x1b[Z')) return { status: 'refused' as const, reason: 'unreachable', message: 'The device running this chat could not take that.' };
      // WHY: Claude Code draws no footer for its plain mode, so the new mode is read off the screen after it settles (session-live.ts noteModeStepped), never guessed.
      // "covered" = a dialog or question holds the screen (or no screen is readable): then nothing is published.
      const screens = ops.screens;
      ops.liveFacts?.noteModeStepped(sessionId, () => {
        if (!screens || screens.queueInputBlock(sessionId) !== null) return { covered: true, screen: null };
        return { covered: false, screen: screens.visibleScreen(sessionId) };
      });
      return { status: 'done' as const };
    },
  }),
  // /fast and /effort: the running device types the command itself (the same guard as the mode step) and records the setting for THAT CHAT in its own per-chat file (chat-modes.ts), which its own picker reads; the Mesh bridge then carries it to the other devices.
  defineChannel({
    name: IPC.MODE_SET, kind: 'handle', peerAllowed: true, remoteAllowed: false, scope: 'session', watched: 'watch-call',
    holdWhileMoving: { answer: (to) => ({ status: 'refused' as const, reason: 'moving', message: movingWords(to) }) },
    handler: async ({ sessionId, setting, value }, ctx) => {
      const ops = await sessionOpsWhenReady(ctx);
      const info = ops.sessionManager.getSession(sessionId);
      if (!info || !isClaudeCode(info.provider)) return { status: 'refused' as const, reason: 'not-a-claude-chat', message: 'That chat has no such setting.' };
      if (ops.screens && ops.screens.queueInputBlock(sessionId) !== null) return { status: 'refused' as const, reason: 'keyboard-busy', message: 'Claude Code is waiting for an answer on the device running this chat, so the setting was not changed.' };
      // A half-typed draft in this device's terminal would get the command appended and submitted: refuse (the prompt answerer's own "draft-in-terminal" rule).
      if (ops.screens && ops.screens.boxDraft(sessionId) !== '') return DRAFT_REFUSED;
      if (!ops.sessionManager.sendInput(sessionId, `/${setting} ${value}\r`)) return { status: 'refused' as const, reason: 'unreachable', message: 'The device running this chat could not take that.' };
      await findChannel(IPC.MODES_SET)?.handler(setting === 'fast' ? { fast: value === 'on', sessionId } : { effort: value, sessionId }, ctx);
      return { status: 'done' as const };
    },
  }),
  defineChannel({
    name: IPC.MODELS_AVAILABLE, kind: 'handle', peerAllowed: true, remoteAllowed: false, scope: 'session', watched: 'watch-call',
    handler: async ({ sessionId }, ctx): Promise<HostModels> => {
      const ops = await sessionOpsWhenReady(ctx);
      const info = ops.sessionManager.getSession(sessionId);
      if (!info) return noModels();
      const kind = meshKindOf(info.provider);
      if (byKind(kind, { 'claude-code': false, native: false, antigravity: true })) return antigravityModels(ctx.runtime);
      // WHY the lists come from host-models.ts: "Move to <device>" asks the same function, so the picker and a move can never disagree about what this device has.
      if (byKind(kind, { 'claude-code': true, native: false, antigravity: false })) return { ...claudeModels(), modes: (await findChannel(IPC.MODES_GET)?.handler({ sessionId }, ctx)) as HostModes ?? undefined };
      const sessions = (await ctx.runtime?.nativeHost.listAsync()) ?? [];
      const row = (sessions as Array<{ sessionId?: string; binding?: { providerId?: string; modelId?: string } }>).find((x) => x?.sessionId === sessionId);
      const b = row?.binding;
      return nativeModels(ctx.runtime as never, b?.providerId && b.modelId ? { providerId: b.providerId, modelId: b.modelId } : null);
    },
  }),
];
