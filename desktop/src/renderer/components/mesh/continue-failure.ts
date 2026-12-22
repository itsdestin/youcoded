// continue-failure.ts — what the app says when "Continue without project files" (or a copy that opened the chat) is refused AFTER the person pressed it (live two-copy test U6: a bare "Couldn't continue this chat on this device." with no reason).
// Only reasons the engine names get their own sentence (docs/error-message-standards.md); a signed-out refusal reuses the app's existing expired-sign-in sentence and its existing "Sign in again" action, nothing new is worded.
import type { MeshFailure } from '../../../shared/mesh-devices-types';
import { announce } from '../../utils/announce';
import { reportFailure } from '../../utils/report-failure';
import { startSignIn } from '../../state/provider-sign-in-store';
import { failureWords } from './mesh-words';

export function reportContinueFailure(failure: MeshFailure, where: string): void {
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
  if ('message' in w) { announce(w.message, { tone: 'error', durationMs: 8000 }); return; }
  // no reason the app can name: the plain fact, the real cause in the log
  reportFailure({ what: 'continue this chat on this device', cause: failure.reason, where, show: 'toast' });
}
