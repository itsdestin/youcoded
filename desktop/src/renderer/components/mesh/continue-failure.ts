// continue-failure.ts — what the app says when "Continue without project files" (or a copy that opened the chat) is refused AFTER the person pressed it (live two-copy test U6: a bare "Couldn't continue this chat on this device." with no reason).
// Only reasons the engine names get their own sentence (docs/error-message-standards.md); a signed-out refusal reuses the app's existing expired-sign-in sentence and its existing "Sign in again" action, nothing new is worded.
import type { MeshFailure } from '../../../shared/mesh-devices-types';
import { announce } from '../../utils/announce';
import { reportFailure } from '../../utils/report-failure';
import { startSignIn } from '../../state/provider-sign-in-store';
import { failureWords } from './mesh-words';
import { showChatHere } from './project-copy-actions';
import { showWhereItRuns, type Words } from './start-failed';

/** A chat left on this device with nothing running: ask for the same start again (only a start without its project reaches here without a `retry` of its own). */
async function startAgain(chat: string, where: string): Promise<void> {
  try {
    const r = await window.claude.mesh?.continueHere({ chatId: chat, talkOnly: true });
    if (!r) return;
    if (r.ok) void showChatHere(chat); else reportContinueFailure(r.failure, where);
  } catch (cause) { reportFailure({ what: 'start this chat on this device', cause, where, show: 'toast' }); }
}

export function reportContinueFailure(failure: MeshFailure, where: string, o: { retry?: () => void; words?: Words } = {}): void {
  // WHY before the sentence: a chat that was handed back is watched again, like after any other hand-over (review)
  if (failure.back) void showWhereItRuns(failure.back, o.words);
  if (failure.reason === 'signed-out') {
    // the same sentence and button the chat's own expired-sign-in card uses (SignInNotices.tsx)
    announce('Your Claude sign-in has expired.', { tone: 'error', untilClosed: true, action: { label: 'Sign in again', onClick: () => { void startSignIn('claude'); } } });
    return;
  }
  if (failure.reason === 'claude-missing') {
    // the Cloud providers card's own words and action
    announce('Claude Code is not installed', { tone: 'error', untilClosed: true, action: { label: 'Install Claude Code', onClick: () => { void (window as any).claude?.claudeCode?.install?.(); } } });
    return;
  }
  const w = failureWords(failure);
  const stayed = failure.stayed;
  // WHY a button that stays: the chat is on this device with nothing running, so the person needs a way to try again that they can see
  const again = stayed ? (o.retry ?? (() => { void startAgain(stayed, where); })) : undefined;
  if ('message' in w) { announce(w.message, again ? { tone: 'error', untilClosed: true, action: { label: 'Try again', onClick: again } } : { tone: 'error', durationMs: 8000 }); return; }
  // no reason the app can name: the plain fact, the real cause in the log
  reportFailure({ what: 'continue this chat on this device', cause: failure.reason, where, show: 'toast' });
}
