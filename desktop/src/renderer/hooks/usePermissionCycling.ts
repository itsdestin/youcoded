import { useEffect, useRef, useCallback, type MutableRefObject, type SetStateAction } from 'react';
import { cycleTarget, useNativePermissionCycle, usePageChatPermission, type PermissionLatest } from './usePermissionCycles';
import { type ModelAlias } from '../components/StatusBar';
import { isInteractiveTarget, isTypingTarget } from '../utils/is-typing-target';
import { focusCameFromPointer } from '../utils/input-modality';
import { usePopupOpen } from './use-esc-close';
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
import { PERMISSION_MODE_MEANING } from './permission-mode-words';

export function usePermissionCycling({ sessionId, registry, showBlockedSend, cycleNativeNow, cycleClaudeNow, toast }: {
  sessionId: string | null;
  registry: SessionRegistry;
  showBlockedSend: ReturnType<typeof useBlockedSend>['showBlockedSend'];
  cycleNativeNow: ReturnType<typeof usePhoneSessionActions>['cycleNativeNow'];
  cycleClaudeNow: ReturnType<typeof usePhoneSessionActions>['cycleClaudeNow'];
  toast?: (message: string) => void;
}) {
  const chatStore = useChatStore();
  // The native chip cycles by its own call and shows the mode returned.
  const { gate: gateSkip, dialog: skipWarning } = useFirstTimeGate('skip-permissions');
  const { gate: gateFullAuto, dialog: fullAutoWarning } = useFirstTimeGate('full-auto');
  const { cycle: cycleAgyMode, gate: gateAgyAuto, dialog: agyAutoWarning } = useAgyModeCycle(sessionId);

  // WHY both cycles take a chat id: a page's chat shows the same chip for ITS chat while another one is in front
  // (hooks/usePermissionCycles.ts). Values are read at press time so any id can be served.
  const latest: MutableRefObject<PermissionLatest<ModelAlias | 'unknown'>> = useRef(null as unknown as PermissionLatest<ModelAlias | 'unknown'>);
  const held = registry.get();
  latest.current = { activeId: sessionId, modes: held.permissionModes as Map<string, PermissionMode | 'unknown'>, nativeModes: held.nativeModes as Map<string, NativePermissionMode | 'unknown'>, models: held.models as Map<string, ModelAlias | 'unknown'> };
  // The native cycle stores through a map updater; hand each changed mode to the chat registry.
  const setNativePermissionModes = useCallback((update: SetStateAction<Map<string, NativePermissionMode | 'unknown'>>) => {
    const before = registry.get().nativeModes;
    const next = typeof update === 'function' ? update(new Map(before)) : update;
    next.forEach((mode, id) => { if (before.get(id) !== mode) registry.dispatch({ type: 'nativeMode', id, mode }); });
  }, [registry]);
  const cycleNativePermission = useNativePermissionCycle({ latest, setNativePermissionModes, gateFullAuto, cycleNativeNow, toast });

  // With a popup open the key is the popup's (Shift+Tab moves focus back), not the hidden chat's.
  const popupOpen = usePopupOpen();

  // Shift+Tab in chat view (terminal view sends it to the PTY itself).
  const cyclePermissionRef = useRef<(() => void) | null>(null);
  const cyclePermission = useCallback((forId?: unknown) => {
    const sessionId = cycleTarget(forId, latest);
    if (!sessionId) return;
    if (String(sessionId).startsWith('pending-handoff:')) return; // a pending tab has no process to cycle
    // Shell is refused: this raw write skips the send guard and would type into the person's prompt.
    if (registry.find(sessionId)?.provider === 'shell') return;
    // Antigravity's modes are set through its process (state/agy-mode.ts).
    if (registry.find(sessionId)?.provider === 'antigravity') { cycleAgyMode(sessionId); return; }
    // Only Claude Code takes Shift+Tab through a PTY.
    if (!isClaudeCode(registry.find(sessionId)?.provider)) return;
    // With a card or pop-up open, Claude Code's menu takes the key: Shift+Tab there approves the change
    // ("Yes, and switch to accept edits"), so nothing is sent while anything is waiting.
    const refused = () => {
      const block = sendBlock(chatStore.getState().get(sessionId), sessionId);
      if (block) showBlockedSend(sessionId, block);
      return !!block;
    };
    if (refused()) return;
    // For the chat being cycled, which may not be the one in front.
    const canBypass = registry.find(sessionId)?.skipPermissions ?? false;
    const currentModel = registry.get().models.get(sessionId) ?? 'unknown';
    const currentPermissionMode: PermissionMode | 'unknown' = registry.get().permissionModes.get(sessionId) ?? 'unknown';
    const canAuto = currentModel === 'opus[1m]';
    // WHY shared with the computer (permission-mode-cycle.ts): a step asked for from a watching device is named by the same rule there.
    const next = nextPermissionMode(currentPermissionMode, { canAuto, canBypass });
    const apply = () => {
      // Again: a card can arrive while the Skip permissions warning is open.
      if (refused()) return;
      toast?.(PERMISSION_MODE_MEANING[next]);
      if (cycleClaudeNow(sessionId, currentPermissionMode, next, refused)) return;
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
  }, [gateSkip, cycleClaudeNow, cycleAgyMode, showBlockedSend, toast]);
  cyclePermissionRef.current = cyclePermission;

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Shift+Tab in a text editor is outdent; in a popup it moves back a control, and must not change the mode behind it.
      // The read-aloud card floats beside the chat for as long as its download runs, so only focus inside it counts.
      if (isTypingTarget(e.target as Element) || popupOpen({ coveringOnly: true }) || (e.target as Element).closest?.('[role="dialog"]')) return;
      // WHY: on a button or link reached by keyboard Shift+Tab goes back one. One that was merely clicked keeps the
      // key for the mode, as it did before.
      if (!focusCameFromPointer() && (isInteractiveTarget(e.target as Element) || (e.target as HTMLElement).tabIndex >= 0)) return;
      if (e.shiftKey && e.key === 'Tab') {
        e.preventDefault();
        cyclePermissionRef.current?.();
      }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [popupOpen]);

  const sessionsRef = useRef<any[]>([]);
  sessionsRef.current = registry.get().sessions;
  const pageChatPermission = usePageChatPermission({ sessionsRef, cycleNative: cycleNativePermission, cycleClaude: cyclePermission,
    modes: registry.get().permissionModes as Map<string, PermissionMode | 'unknown'>, nativeModes: registry.get().nativeModes as Map<string, NativePermissionMode | 'unknown'> });

  return { gateSkip, skipWarning, gateFullAuto, fullAutoWarning, gateAgyAuto, agyAutoWarning, cycleNativePermission, cyclePermission, pageChatPermission };
}
