// After "Continue here" the window starts the chat itself. If the program exits at once, the engine gives the chat back and
// this says so. Not awaited by the screens: an ordinary start is not slowed at all.
import type { MeshContinueRequest } from '../../../shared/mesh-devices-types';
import { reportFailure } from '../../utils/report-failure';
import { failureWords } from './mesh-words';

export function confirmStarted(chat: Pick<MeshContinueRequest, 'chatId' | 'version'>, sessionId: string): void {
  const call = window.claude.mesh?.continueHere({ ...chat, startedSession: sessionId });
  void call?.then((ack) => {
    if (ack.ok) return;
    const w = failureWords(ack.failure);
    reportFailure({ what: 'bring the chat here (it stays where it was)', cause: 'message' in w ? w.message : undefined, where: 'confirmStarted', show: 'toast' });
  }, () => { /* benign: the question could not be asked; the session's own ending is still on screen */ });
}
