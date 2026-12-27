// App's adapters for the phone's instant Close and permission-mode chip (behaviour: state/phone-session-actions.ts).
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { chooseAfterDestroyed } from '../state/remote-place';
import { usePendingKeys, registerPendingResume } from '../state/pending-action';
import { closeSession, setNativeModeNow, cycleClaudeModeNow } from '../state/phone-session-actions';
import { NATIVE_MODES } from '../state/session-registry';
import type { SessionRegistry } from './useSessionRegistry';
import type { PermissionMode } from '../../shared/types';
import type { NativePermissionMode } from '../../shared/permission-types';

export function usePhoneSessionActions<S extends { id: string }>(a: {
  sessionId: string | null;
  sessions: S[];
  setSessionId: (f: string | null | ((cur: string | null) => string | null)) => void;
  /** App's full local removal. */
  removeSessionLocally: (id: string) => void;
  registry: SessionRegistry;
  refill: (sessionId: string) => Promise<unknown>;
}) {
  const { sessionId, sessions, setSessionId, removeSessionLocally, registry, refill } = a;
  // Read after the computer answers: the conversation open NOW.
  const live = useRef(sessionId);
  live.current = sessionId;

  // A phone hides a closing chat at once and dims the mode chip until confirmed.
  const closingKeys = usePendingKeys('close:');
  const modePending = usePendingKeys('mode:');
  const stripSessions = useMemo(() => (closingKeys.size ? sessions.filter((s) => !closingKeys.has(`close:${s.id}`)) : sessions), [sessions, closingKeys]);

  // A lost answer on a live connection is settled like a reconnect.
  useEffect(() => { registerPendingResume(refill); return () => registerPendingResume(null); }, [refill]);

  // A chat that crashed while its close question was up has nothing left to destroy.
  const closeNow = useCallback((id: string, name?: string) => (registry.get().ended.has(id) ? removeSessionLocally(id) : closeSession({
    id, name,
    // WHY userClose: this is the person's own close, the only kind that closes the chat on their other devices too.
    destroy: () => window.claude.session.destroy(id, { userClose: true }),
    list: () => window.claude.session.list(),
    leave: () => {
      // Move off a closing chat; undo restores the selection unless the person chose another.
      if (live.current !== id) return () => {};
      const moved = chooseAfterDestroyed({ destroyedId: id, currentId: id, remainingIds: registry.get().sessions.filter((s) => s.id !== id).map((s) => s.id), focusSessionId: null });
      setSessionId(moved);
      return () => setSessionId((cur) => (cur === moved ? id : cur));
    },
    finish: () => removeSessionLocally(id),
  })), [removeSessionLocally, setSessionId, registry]);

  /** True when this is a phone and the change was taken over. */
  const cycleNativeNow = useCallback((sid: string, from: string, to: NativePermissionMode): boolean => setNativeModeNow({
    sessionId: sid, from, to, valid: NATIVE_MODES,
    read: () => registry.get().nativeModes.get(sid),
    write: (m) => registry.dispatch({ type: 'nativeMode', id: sid, mode: m as NativePermissionMode }),
    set: () => window.claude.native.setPermissionMode(sid, to),
    readHost: () => (window as any).claude.native.getPermissionMode(sid),  // in preload and the shim, not the renderer's Window type
  }), [registry]);

  const cycleClaudeNow = useCallback((sid: string, from: string, to: PermissionMode, refused: () => boolean): boolean => cycleClaudeModeNow({
    sessionId: sid, from, to, refused,
    read: () => registry.get().permissionModes.get(sid),
    write: (m) => registry.dispatch({ type: 'permissionMode', id: sid, mode: m as PermissionMode | 'unknown' }),
    sendKey: () => window.claude.session.sendInput(sid, '\x1b[Z'),
  }), [registry]);

  return { stripSessions, modePending, closeNow, cycleNativeNow, cycleClaudeNow };
}
