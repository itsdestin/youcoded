// App's holder for the chat registry (state/session-registry.ts).
//
// WHY the ref is the truth and useState only draws it: the computer's pushes are handled by listeners registered once,
// which must see what the previous push did without waiting for a render, and must be free to act on it (a state updater
// may not: React can run it twice). WHY not an external store: its updates render ahead of the plain state set in the
// same handler, which would draw one frame with a chat gone and still selected.
import { useState } from 'react';
import { emptyRegistry, sessionRegistryReducer, NATIVE_MODES, type SessionRegistryAction } from '../state/session-registry';
import type { NativePermissionMode } from '../../shared/permission-types';

export function useSessionRegistry() {
  const [state, setState] = useState(emptyRegistry);
  const [registry] = useState(() => {
    let current = emptyRegistry;
    const dispatch = (action: SessionRegistryAction) => {
      const next = sessionRegistryReducer(current, action);
      if (next === current) return;
      current = next;
      setState(next);
    };
    return {
      get: () => current,
      find: (id: string | null | undefined): any => current.sessions.find((s) => s.id === id),
      has: (id: string) => current.sessions.some((s) => s.id === id),
      dispatch,
      /** Ask the computer for a native chat's permission mode; what is already held (a push, a click) wins. An answer this
       *  build does not know, or none, is 'unknown': showing 'ask' could understate what the chat is allowed to do. */
      askNativeMode: (id: string) => {
        const ask = (window as any).claude?.native?.getPermissionMode;
        if (!ask) return;
        const hold = (mode: unknown) => dispatch({ type: 'nativeMode', id, ifAbsent: true,
          mode: NATIVE_MODES.includes(mode as NativePermissionMode) ? (mode as NativePermissionMode) : 'unknown' });
        (ask(id) as Promise<string>).then(hold, () => hold(undefined));
      },
    };
  });
  return [state, registry] as const;
}

export type SessionRegistry = ReturnType<typeof useSessionRegistry>[1];
