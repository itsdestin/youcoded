import { useCallback, useSyncExternalStore } from 'react';
import { useChatStore } from '../state/chat-context';
import { backgroundCommandList, type BackgroundCommand } from '../state/background-commands';

const NONE: BackgroundCommand[] = [];

/**
* The session's background commands and watchers, oldest first, for the "Background" chip (helpers are the Subagents chip's).
* Cached selector: the array only changes when a command launches or ends (perf rule 3).
*/
export function useBackgroundCommands(sessionId: string | undefined): BackgroundCommand[] {
  const store = useChatStore();
  const subscribe = useCallback(
    (cb: () => void) => (sessionId ? store.subscribeSession(sessionId, cb) : () => {}),
    [store, sessionId],
  );
  const getSnapshot = useCallback(
    () => (sessionId ? backgroundCommandList(store.getSession(sessionId)) : NONE),
    [store, sessionId],
  );
  return useSyncExternalStore(subscribe, getSnapshot);
}
