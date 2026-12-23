import { NATIVE_MODES } from '../state/session-registry';
import { useEffect, useRef, useCallback } from 'react';
import { type ModelAlias } from '../components/StatusBar';
import { isTypingTarget } from '../utils/is-typing-target';
import { nextPermissionMode } from '../../shared/permission-mode-cycle';
import { getWatchState } from '../state/watch-state';
import { isClaudeCode } from '../../shared/session-capabilities';
import { useChatStore } from '../state/chat-context';
import { sendBlock } from '../state/pty-input-gate';
import { useBlockedSend } from './useBlockedSend';
import type { PermissionMode } from '../../shared/types';
import type { NativePermissionMode } from '../../shared/permission-types';
import { useAgyModeCycle } from './useAgyModeCycle';
import { usePhoneSessionActions } from './usePhoneSessionActions';
import { useFirstTimeGate } from '../components/FirstTimeWarning';
import type { SessionRegistry } from './useSessionRegistry';

export function usePermissionCycling({ sessionId, registry, currentModel, canBypass, currentPermissionMode, currentNativeMode,
  showBlockedSend, cycleNativeNow, cycleClaudeNow }: {
  sessionId: string | null;
  registry: SessionRegistry;
  currentModel: ModelAlias | 'unknown';
  canBypass: boolean;
  currentPermissionMode: PermissionMode | 'unknown';
  currentNativeMode: NativePermissionMode | 'unknown';
  showBlockedSend: ReturnType<typeof useBlockedSend>['showBlockedSend'];
  cycleNativeNow: ReturnType<typeof usePhoneSessionActions>['cycleNativeNow'];
  cycleClaudeNow: ReturnType<typeof usePhoneSessionActions>['cycleClaudeNow'];
}) {
  const chatStore = useChatStore();
  // The native chip cycles by its own call and shows the mode returned.
  const { gate: gateSkip, dialog: skipWarning } = useFirstTimeGate('skip-permissions');
  const { gate: gateFullAuto, dialog: fullAutoWarning } = useFirstTimeGate('full-auto');
  const { cycle: cycleAgyMode, gate: gateAgyAuto, dialog: agyAutoWarning } = useAgyModeCycle(sessionId);

  const cycleNativePermission = useCallback(async () => {
    if (!sessionId) return;
    const cycle: NativePermissionMode[] = ['ask', 'auto-edit', 'full-auto'];
    // 'unknown' gives -1, wrapping to 0.
    const idx = cycle.indexOf(currentNativeMode as NativePermissionMode);
    const next = cycle[(idx + 1) % cycle.length];
    const apply = async () => {
    if (cycleNativeNow(sessionId, currentNativeMode, next)) return;   // R6-2: a phone draws the new mode at once (hooks/usePhoneSessionActions.ts)
    try {
      const applied = await window.claude.native.setPermissionMode(sessionId, next);
      // A remote refusal is an object: keep the old mode.
      if (NATIVE_MODES.includes(applied as NativePermissionMode)) {
        registry.dispatch({ type: 'nativeMode', id: sessionId, mode: applied as NativePermissionMode });
      } else {
        console.error('Native permission mode not applied:', applied);
      }
    } catch (err) {
      // A rejection is a host wiring bug: leave the chip as is.
      console.error('Failed to set native permission mode:', err);
    }
    };
    // Cycling INTO Full auto switches it on: first time, warn.
    if (next === 'full-auto') { gateFullAuto(() => { void apply(); }); return; }
    await apply();
  }, [sessionId, currentNativeMode, gateFullAuto, cycleNativeNow]);

  // Shift+Tab in chat view (terminal view sends it to the PTY itself).
  const cyclePermissionRef = useRef<(() => void) | null>(null);
  const cyclePermission = useCallback(() => {
    if (!sessionId) return;
    // Shell is refused: this raw write skips the send guard and would type into the person's prompt.
    if (registry.find(sessionId)?.provider === 'shell') return;
    // Antigravity's modes are set through its process (state/agy-mode.ts).
    if (registry.find(sessionId)?.provider === 'antigravity') { cycleAgyMode(sessionId); return; }
    // Only Claude Code takes Shift+Tab through a PTY.
    if (!isClaudeCode(registry.find(sessionId)?.provider)) return;
    // An unreported pop-up would take the key and the chip would show a mode never applied.
    const block = sendBlock(chatStore.getState().get(sessionId), sessionId);
    if (block?.kind === 'screen') { showBlockedSend(sessionId, block); return; }
    const canAuto = currentModel === 'opus[1m]';
    // WHY shared with the computer (permission-mode-cycle.ts): a step asked for from a watching device is named by the same rule there.
    const next = nextPermissionMode(currentPermissionMode, { canAuto, canBypass });
    const apply = () => {
      if (cycleClaudeNow(sessionId, currentPermissionMode, next)) return;
      registry.dispatch({ type: 'permissionMode', id: sessionId, mode: next });
      // Destin, watching deck W-13: full parity. A chat another device runs: that device takes the step itself; a refusal puts the chip back (it never claims a mode that was not applied).
      if (getWatchState(sessionId)) {
        const putBack = () => registry.dispatch({ type: 'permissionMode', id: sessionId, mode: currentPermissionMode });
        void window.claude.mesh?.watchCall?.(sessionId, 'mode:cycle').then((r) => {
          if (!(r.ok && (r.result as { status?: string } | null)?.status === 'done')) putBack();
        }).catch(putBack);
        return;
      }
      window.claude.session.sendInput(sessionId, '\x1b[Z');
    };
    // 'bypass' is Skip permissions: same first-time warning as the toggle.
    if (next === 'bypass') { gateSkip(apply); return; }
    apply();
  }, [sessionId, canBypass, currentPermissionMode, currentModel, gateSkip, cycleClaudeNow, cycleAgyMode, showBlockedSend]);
  cyclePermissionRef.current = cyclePermission;

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Shift+Tab in a text editor is outdent.
      if (isTypingTarget(e.target as Element)) return;
      if (e.shiftKey && e.key === 'Tab') {
        e.preventDefault();
        cyclePermissionRef.current?.();
      }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, []);

  return { gateSkip, skipWarning, gateFullAuto, fullAutoWarning, gateAgyAuto, agyAutoWarning, cycleNativePermission, cyclePermission };
}
