// A real ChatProvider store a hook test can seed and dispatch BEFORE renderHook.
// `store` is a delegating handle bound at render time: call it only inside act()
// after rendering.
import React, { useRef } from 'react';
import { ChatProvider, useChatStore, type ChatStore } from '../../src/renderer/state/chat-context';
import type { ChatAction, ChatState, SessionChatState } from '../../src/renderer/state/chat-types';

function createStoreHandle(): ChatStore {
  let real: ChatStore | null = null;
  const requireReal = (): ChatStore => {
    if (!real) throw new Error('chat-store-harness: store used before the wrapper mounted');
    return real;
  };
  return {
    getState: (): ChatState => requireReal().getState(),
    getSession: (id: string): SessionChatState => requireReal().getSession(id),
    subscribeSession: (id: string, cb: () => void) => requireReal().subscribeSession(id, cb),
    subscribeAll: (cb: () => void) => requireReal().subscribeAll(cb),
    dispatch: (action: ChatAction) => requireReal().dispatch(action),
    dispatchMany: (actions: ChatAction[]) => requireReal().dispatchMany(actions),
    // Internal bind point — not part of the ChatStore interface real callers
    // see, only used by Capture below.
    __bind: (r: ChatStore) => { real = r; },
  } as ChatStore & { __bind: (r: ChatStore) => void };
}

function Capture({ handle, sessionIds, children }: {
  handle: ChatStore & { __bind: (r: ChatStore) => void };
  sessionIds: string[];
  children: React.ReactNode;
}) {
  const store = useChatStore();
  const bound = useRef(false);
  if (!bound.current) {
    bound.current = true;
    handle.__bind(store);
    for (const id of sessionIds) store.dispatch({ type: 'SESSION_INIT', sessionId: id });
  }
  return React.createElement(React.Fragment, null, children);
}

export function makeStoreWrapper(sessionIds: string[] = []): {
  wrapper: (props: { children: React.ReactNode }) => React.ReactElement;
  store: ChatStore;
} {
  const handle = createStoreHandle() as ChatStore & { __bind: (r: ChatStore) => void };
  function Wrapper({ children }: { children: React.ReactNode }) {
    return React.createElement(
      ChatProvider,
      null,
      // `children` goes IN the props object, not as createElement's third
      // argument: Capture declares it as a required prop, and the third-argument
      // overload does not satisfy a required `children` in the props type.
      React.createElement(Capture, { handle, sessionIds, children }),
    );
  }
  return { wrapper: Wrapper, store: handle };
}

export function dispatchTo(store: ChatStore, action: ChatAction) {
  store.dispatch(action);
}
