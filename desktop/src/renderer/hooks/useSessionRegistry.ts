// App's holder for the chat registry (state/session-registry.ts). The ref is the truth and useState only draws: once-registered
// push listeners must see the previous push at once, and an updater may run twice. An external store would render ahead of
// plain state set in the same handler (a chat gone but still selected for a frame).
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
      /** Ask a native chat's permission mode; what is already held wins. An unknown answer is 'unknown': 'ask' could understate
      *  what the chat may do. */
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
