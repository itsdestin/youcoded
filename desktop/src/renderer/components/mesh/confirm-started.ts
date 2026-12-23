// confirm-started.ts — after the window resumes a chat it just brought from another device, ask the engine whether it actually came up.
// WHY: a program that exits within moments left the chat running on no device. The engine then gives it back to where it came from (main/first-start.ts, mesh/devices-ui.ts). Nothing is asked of
// the person on success; a failure says which device failed and where the chat is now.
import type { MeshContinueRequest } from '../../../shared/mesh-devices-types';
import { reportFailure } from '../../utils/report-failure';
import { reportContinueFailure } from './continue-failure';
import { failureWords } from './mesh-words';
import { putBackInHere, takeCarried, type Words } from './start-failed';

/** `again` resumes the chat here once more; offered when it stayed on this device. `held`: words waiting for that second try. */
export function confirmStarted(chat: Pick<MeshContinueRequest, 'chatId' | 'version'>, sessionId: string, again?: () => Promise<boolean>, held?: Words, triedAgain = false): void {
  const call = window.claude.mesh?.continueHere({ ...chat, startedSession: sessionId });
  void call?.then((ack) => {
    if (ack.ok) {
      takeCarried(sessionId);
      if (held) void putBackInHere(sessionId, held);
      return;
    }
    const words = takeCarried(sessionId) ?? held;
    if (ack.failure.here) {
      // once more by itself: what may pass does; the first program has ended, so there are never two
      if (again && !triedAgain && ack.failure.reason === 'cannot-start') { void again().then((started) => { if (started) confirmStarted(chat, sessionId, again, words, true); }); return; }
      const retry = again && (() => { void again().then((started) => { if (started) confirmStarted(chat, sessionId, again, words, true); }); });
      reportContinueFailure(ack.failure, 'confirmStarted', { retry, words });
      return;
    }
    const w = failureWords(ack.failure);
    reportFailure({ what: 'bring the chat here', cause: 'message' in w ? w.message : undefined, where: 'confirmStarted', show: 'toast' });
  }, (cause) => { reportFailure({ what: 'check that the chat started', cause, where: 'confirmStarted', show: 'log-only' }); });
}
