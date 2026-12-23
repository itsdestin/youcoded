// usePermissionCycles.ts — the permission chip's cycle for a chat that may not be the one in front.
//
// WHY a session id: a page's chat is a real session shown beside a page while another chat is in front, with its own
// mode chip. The values a cycle needs are read at press time from the refs below. The native cycle lives here; the
// Claude Code cycle and the wiring live in usePermissionCycling.ts.
import { useCallback, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { PermissionMode } from '../../shared/types';
import type { NativePermissionMode } from '../../shared/permission-types';
import { NATIVE_MODES } from '../state/session-registry';
import { PERMISSION_MODE_MEANING } from './permission-mode-words';

type ClaudeModes = Map<string, PermissionMode | 'unknown'>;
type NativeModes = Map<string, NativePermissionMode | 'unknown'>;

export interface PermissionLatest<M> {
  activeId: string | null;
  modes: ClaudeModes;
  nativeModes: NativeModes;
  models: Map<string, M>;
}

/** The newest values, for callbacks that must serve any session's id without being rebuilt per change. */
export function usePermissionLatest<M>(now: PermissionLatest<M>): MutableRefObject<PermissionLatest<M>> {
  const ref = useRef(now);
  ref.current = now;
  return ref;
}

/** A click passes its event as the first argument; only a string is a session id. */
export function cycleTarget(forId: unknown, latest: { current: { activeId: string | null } }): string | null {
  return typeof forId === 'string' ? forId : latest.current.activeId;
}

/** Native chip: ask → auto-edit → plan → full-auto → ask through the host (NOT a PTY Shift+Tab — native sessions have no
 *  PTY). The host returns the APPLIED mode, which is authoritative: state updates from the return value, not the
 *  optimistic `next` (there is no screen-scrape correction path). */
export function useNativePermissionCycle<M>(deps: {
  latest: MutableRefObject<PermissionLatest<M>>;
  setNativePermissionModes: Dispatch<SetStateAction<NativeModes>>;
  /** First-time warning for Full auto: runs `proceed` at once when already acknowledged. */
  gateFullAuto: (proceed: () => void, declined?: () => void) => void;
  /** R6-2: a phone draws the new mode at once (hooks/usePhoneSessionActions.ts); true = handled there. */
  cycleNativeNow: (sessionId: string, from: NativePermissionMode | 'unknown', to: NativePermissionMode) => boolean;
  /** Says what the new mode means. */
  toast?: (message: string) => void;
}) {
  const { latest, setNativePermissionModes, gateFullAuto, cycleNativeNow, toast } = deps;
  return useCallback(async (forId?: unknown) => {
    const sessionId = cycleTarget(forId, latest);
    if (!sessionId) return;
    const current: NativePermissionMode | 'unknown' = latest.current.nativeModes.get(sessionId) ?? 'ask';
    // `current` may be 'unknown' — indexOf then returns -1, which wraps to index 0: cycling from unknown starts fresh.
    const next = NATIVE_MODES[(NATIVE_MODES.indexOf(current as NativePermissionMode) + 1) % NATIVE_MODES.length];
    const apply = async (to = next) => {
      if (cycleNativeNow(sessionId, current, to)) { toast?.(PERMISSION_MODE_MEANING[to]); return; }
      try {
        const applied = await window.claude.native.setPermissionMode(sessionId, to);
        // Validate before storing: the normal path returns a bare mode string, but the remote path turns a host
        // throw into a resolved {ok:false,...} object (remote-shim). Storing that would corrupt the chip's
        // PERMISSION_DISPLAY lookup — leave state unchanged on anything unexpected.
        if (NATIVE_MODES.includes(applied as NativePermissionMode)) {
          setNativePermissionModes((prev) => new Map(prev).set(sessionId, applied as NativePermissionMode));
          toast?.(PERMISSION_MODE_MEANING[applied as NativePermissionMode]);
        } else {
          console.error('Native permission mode not applied:', applied);
        }
      } catch (err) {
        // A rejected invoke means an unknown-mode wiring bug in the host — leave the chip on its current mode
        // rather than lying about state.
        console.error('Failed to set native permission mode:', err);
      }
    };
    // Cycling INTO Full auto is switching it on: the first time, the warning.
    // WHY: Plan's next stop is Full auto, so Cancel goes on to Ask first (as Antigravity's Auto does); else Plan has no way out.
    if (next === 'full-auto') { gateFullAuto(() => { void apply(); }, current === 'plan' ? () => { void apply('ask'); } : undefined); return; }
    await apply();
  }, [latest, setNativePermissionModes, gateFullAuto, cycleNativeNow, toast]);
}

/** The page chat's chip: that session's mode, and the same cycle the status bar's chip runs. Null where there is
 *  nothing to cycle (no such session, or a shell). */
export function usePageChatPermission(deps: {
  sessionsRef: { current: ReadonlyArray<{ id: string; provider?: string }> };
  cycleNative: (id: string) => unknown;
  cycleClaude: (id: string) => void;
  /** WHY the maps themselves, not a ref: a new function when a mode changes is what redraws the chip. */
  modes: ClaudeModes;
  nativeModes: NativeModes;
}) {
  const { sessionsRef, cycleNative, cycleClaude, modes, nativeModes } = deps;
  return useCallback((id: string) => {
    const s = sessionsRef.current.find((x) => x.id === id);
    // Antigravity's modes are neither of these two sets, so no chip rather than a wrong one.
    if (!s || s.provider === 'shell' || s.provider === 'antigravity') return null;
    // AGY-SILENT-DEFAULT: shell and Antigravity returned above, so the other branch is Claude Code.
    return s.provider === 'native'
      ? { mode: nativeModes.get(id) ?? ('ask' as const), cycle: () => { void cycleNative(id); } }
      : { mode: modes.get(id) ?? ('unknown' as const), cycle: () => cycleClaude(id) };
  }, [sessionsRef, cycleNative, cycleClaude, modes, nativeModes]);
}
