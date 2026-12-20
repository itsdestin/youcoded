import { dispatchSlashCommand, type DispatcherCallbacks } from '../../src/renderer/state/slash-command-dispatcher';
import type { ChatAction } from '../../src/renderer/state/chat-types';

// WHY shared: the two slash-command dispatcher test files drove the dispatcher with the
// same chat-view / empty-timeline input and differed only in the raw text and callbacks.
export function dispatchSlash(raw: string, callbacks: DispatcherCallbacks = {}, dispatch: (a: ChatAction) => void = () => {}) {
  return dispatchSlashCommand({
    raw,
    sessionId: 'sess-1',
    view: 'chat',
    files: [],
    dispatch,
    timeline: [],
    callbacks,
    deferUiEffectsToRuntime: false,
  });
}
