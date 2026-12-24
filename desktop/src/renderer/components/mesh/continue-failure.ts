// continue-failure.ts — what the app says when "Continue without project files" (or a copy that opened the chat) is refused AFTER the person pressed it (live two-copy test U6: a bare "Couldn't continue this chat on this device." with no reason).
// Only reasons the engine names get their own sentence (docs/error-message-standards.md); a signed-out refusal says what the chat's own signed-out bar says.
import type { MeshFailure } from '../../../shared/mesh-devices-types';
import { announce } from '../../utils/announce';
import { reportFailure } from '../../utils/report-failure';
import { startSignIn } from '../../state/provider-sign-in-store';
import { installWithAgyNotice } from '../../state/agy-notice';
import { AGY_INSTALL_FAILED, AGY_INSTALL_PAGE } from '../../hooks/useAgyInstall';
import { failureWords, stuckWords } from './mesh-words';
import { deviceNoun } from '../../platform';
import { showChatHere } from './project-copy-actions';
import { showWhereItRuns, type Words } from './start-failed';
import { continueHereAsking } from './model-ask';

/** A chat left on this device with nothing running: ask for the same start again (only a start without its project reaches here without a `retry` of its own). */
async function startAgain(chat: string, where: string): Promise<void> {
  try {
    const r = await continueHereAsking({ chatId: chat, talkOnly: true });
    if (!r || (!r.ok && r.failure.reason === 'cancelled')) return;
    if (r.ok) void showChatHere(chat); else reportContinueFailure(r.failure, where);
  } catch (cause) { reportFailure({ what: 'start this chat on this device', cause, where, show: 'toast' }); }
}

/** The Antigravity card's own button: Install where YouCoded can install it here, else Google's page. */
async function offerAgyInstall(): Promise<void> {
  const here = await window.claude.antigravity?.status().then((s) => s.installHere === true, () => false /* benign: Google's page is offered */);
  const install = async (): Promise<void> => {
    const r = await installWithAgyNotice(() => {}).catch((cause: unknown) => ({ success: false as const, error: cause instanceof Error ? cause.message : '' }));
    if (r !== 'declined' && !r.success) announce(`${AGY_INSTALL_FAILED} ${r.error ?? ''}`.trim(), { tone: 'error', untilClosed: true, action: { label: 'Try again', onClick: () => { void install(); } } });
  };
  announce('Antigravity is not installed', { tone: 'error', untilClosed: true, action: here ? { label: 'Install Antigravity', onClick: () => { void install(); } } : { label: 'Open install page', onClick: () => { void window.claude.shell.openExternal(AGY_INSTALL_PAGE); } } });
}

export function reportContinueFailure(failure: MeshFailure, where: string, o: { retry?: () => void; words?: Words } = {}): void {
  // WHY before the sentence: a chat that was handed back is watched again, like after any other hand-over (review)
  if (failure.back) void showWhereItRuns(failure.back, o.words);
  if (failure.reason === 'signed-out') {
    // the sentence and button of the bar above the message box
    announce(stuckWords.signedOut(deviceNoun()), { tone: 'error', untilClosed: true, action: { label: stuckWords.signIn, onClick: () => { void startSignIn('claude'); } } });
    return;
  }
  if (failure.reason === 'claude-missing') {
    // the Cloud providers card's own words and action
    announce('Claude Code is not installed', { tone: 'error', untilClosed: true, action: { label: 'Install Claude Code', onClick: () => { void (window as any).claude?.claudeCode?.install?.(); } } });
    return;
  }
  // Antigravity's own buttons, where this device is the one that lacks something (its notice has only the sentence)
  if (failure.reason === 'agy-signed-out') {
    announce('Antigravity is not signed in', { tone: 'error', untilClosed: true, action: { label: 'Sign in with Google', onClick: () => { void startSignIn('antigravity'); } } });
    return;
  }
  if (failure.reason === 'agy-missing') { void offerAgyInstall(); return; }
  const w = failureWords(failure);
  const stayed = failure.stayed;
  // WHY a button that stays: the chat is on this device with nothing running, so the person needs a way to try again that they can see
  const again = stayed ? (o.retry ?? (() => { void startAgain(stayed, where); })) : undefined;
  if ('message' in w) { announce(w.message, again ? { tone: 'error', untilClosed: true, action: { label: 'Try again', onClick: again } } : { tone: 'error', durationMs: 8000 }); return; }
  // no reason the app can name: the plain fact, the real cause in the log
  reportFailure({ what: 'continue this chat on this device', cause: failure.reason, where, show: 'toast' });
}
