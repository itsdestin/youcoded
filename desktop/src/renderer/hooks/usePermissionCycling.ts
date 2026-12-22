// Stepping a chat through its permission modes (the status bar chip and Shift+Tab), and the first-time warnings on the
// way into the two that stop asking.
import { NATIVE_MODES } from '../state/session-registry';
import { useEffect, useRef, useCallback } from 'react';
import { type ModelAlias } from '../components/StatusBar';
import { isTypingTarget } from '../utils/is-typing-target';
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
  // Native permission chip: cycle ask → auto-edit → full-auto → ask via the
  // Task 12 IPC (NOT a PTY Shift+Tab — native sessions have no PTY). The IPC
  // returns the APPLIED mode, which is authoritative — state updates from the
  // return value, not the optimistic `next` (no screen-scrape correction path).
  // First-time warnings (Destin, 2026-09-10): the first time Skip permissions
  // or Full auto is switched on, and the first session on a small model, a
  // plain explainer with an "I understand" checkbox for the two dangerous
  // ones. `gate(proceed)` runs proceed at once when already acknowledged.
  // The session strip and the Resume browser carry their own gates; these
  // three cover the welcome form and the status-bar chip.
  const { gate: gateSkip, dialog: skipWarning } = useFirstTimeGate('skip-permissions');
  const { gate: gateFullAuto, dialog: fullAutoWarning } = useFirstTimeGate('full-auto');
  const { cycle: cycleAgyMode, gate: gateAgyAuto, dialog: agyAutoWarning } = useAgyModeCycle(sessionId);

  const cycleNativePermission = useCallback(async () => {
    if (!sessionId) return;
    const cycle: NativePermissionMode[] = ['ask', 'auto-edit', 'full-auto'];
    // currentNativeMode may be 'unknown' — indexOf then legitimately returns -1,
    // which wraps to index 0 below, so cycling from an unknown state starts fresh.
    const idx = cycle.indexOf(currentNativeMode as NativePermissionMode);
    const next = cycle[(idx + 1) % cycle.length];
    const apply = async () => {
    if (cycleNativeNow(sessionId, currentNativeMode, next)) return;   // R6-2: a phone draws the new mode at once (hooks/usePhoneSessionActions.ts)
    try {
      const applied = await window.claude.native.setPermissionMode(sessionId, next);
      // Validate before storing: the normal path returns a bare mode string, but
      // the remote path converts a host throw into a resolved {ok:false,...}
      // object (remote-shim). Storing that would corrupt the chip's
      // PERMISSION_DISPLAY lookup — leave state unchanged on anything unexpected.
      if (NATIVE_MODES.includes(applied as NativePermissionMode)) {
        registry.dispatch({ type: 'nativeMode', id: sessionId, mode: applied as NativePermissionMode });
      } else {
        console.error('Native permission mode not applied:', applied);
      }
    } catch (err) {
      // A rejected invoke means an unknown-mode wiring bug in the host — leave
      // the chip on its current (unchanged) mode rather than lying about state.
      console.error('Failed to set native permission mode:', err);
    }
    };
    // Cycling INTO Full auto is switching it on: the first time, the warning.
    if (next === 'full-auto') { gateFullAuto(() => { void apply(); }); return; }
    await apply();
  }, [sessionId, currentNativeMode, gateFullAuto, cycleNativeNow]);

  // Shift+Tab cycles permission mode in chat view
  // (In terminal view, the raw escape code reaches the PTY directly)
  const cyclePermissionRef = useRef<(() => void) | null>(null);
  const cyclePermission = useCallback(() => {
    if (!sessionId) return;
    // 'auto' is plan-gated by Anthropic — only included in the optimistic cycle
    // when the active session is on Opus 4.7 1M (the only model in our
    // ModelAlias union that has access). On other models, CC's Shift+Tab won't
    // surface auto, so showing it would create a click-but-nothing-happens
    // state. The PTY watcher above corrects mismatches within ~1 tick anyway.
    // A shell session has no permission modes to cycle, and the write below is a
    // RAW sendInput that bypasses guardedPtySend/canPtySend entirely — its only
    // other shield is isTypingTarget, which is false whenever xterm does not
    // hold focus. Open Run in terminal, click the header pill, press Shift+Tab,
    // and the app types \x1b[Z at the user's own prompt. Inert on a default
    // bash/zsh/fish, but a bound shift-tab (oh-my-zsh reverse-menu-complete,
    // fish complete-and-search) edits the line they are about to run. This is
    // the guard that makes pty-input-gate's "exactly once, at creation, and
    // never again" true.
    if (registry.find(sessionId)?.provider === 'shell') return;
    // Antigravity's modes are its own and are set through its process, not a terminal key (state/agy-mode.ts).
    if (registry.find(sessionId)?.provider === 'antigravity') { cycleAgyMode(sessionId); return; }
    // WHY isClaudeCode: only Claude Code cycles modes by Shift+Tab into a PTY. A native chat has no PTY; without
    // this the optimistic mode state is written and \x1b[Z is sent to a session with nothing to read it.
    if (!isClaudeCode(registry.find(sessionId)?.provider)) return;
    // An unreported Claude Code pop-up has the keyboard (review F5): Shift+Tab
    // would go to it, and the optimistic chip would show a mode never applied.
    // Hook-reported cards keep today's behaviour, so only the screen verdict.
    const block = sendBlock(chatStore.getState().get(sessionId), sessionId);
    if (block?.kind === 'screen') { showBlockedSend(sessionId, block); return; }
    const canAuto = currentModel === 'opus[1m]';
    const cycle: PermissionMode[] = [
      'normal',
      'auto-accept',
      'plan',
      ...(canAuto ? ['auto' as PermissionMode] : []),
      ...(canBypass ? ['bypass' as PermissionMode] : []),
    ];
    // currentPermissionMode may be 'unknown' — indexOf then legitimately returns
    // -1, which wraps to index 0 below, so cycling from an unknown state starts fresh.
    const idx = cycle.indexOf(currentPermissionMode as PermissionMode);
    const next = cycle[(idx + 1) % cycle.length];
    const apply = () => {
      if (cycleClaudeNow(sessionId, currentPermissionMode, next)) return;
      registry.dispatch({ type: 'permissionMode', id: sessionId, mode: next });
      // Send Shift+Tab to the PTY to cycle Claude Code's permission mode
      window.claude.session.sendInput(sessionId, '\x1b[Z');
    };
    // 'bypass' IS Skip permissions, reached by cycling: the first time, the
    // same warning the form's toggle shows.
    if (next === 'bypass') { gateSkip(apply); return; }
    apply();
  }, [sessionId, canBypass, currentPermissionMode, currentModel, gateSkip, cycleClaudeNow, cycleAgyMode, showBlockedSend]);
  cyclePermissionRef.current = cyclePermission;

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Shift+Tab inside a text editor means OUTDENT — this capture-phase
      // handler would otherwise steal it and cycle the session's permission
      // mode from inside the CodeMirror editor (spec §12.6).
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
