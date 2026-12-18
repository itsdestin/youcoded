// AgyStartError — the existing <ErrorState> for an Antigravity chat that would not start, with the buttons the code allows.
// No new visual: ErrorState draws the red notice box; Try again / Report bug are its own actions (docs/error-message-standards.md).
// Not signed in is the one failure the app can fix on the spot, so it gets the sign-in itself (the same flow and words as the chat's card).
import React, { useEffect, useRef, useState } from 'react';
import { Callout, ErrorState } from './ui';
import { BugReportPopup } from './development/BugReportPopup';
import { useSignInCard } from './SignInNotices';
import { getCapabilities } from '../platform';
import { type AgyErrorCopy } from '../utils/agy-error-copy';
import { AGY_INSTALL_FAILED, useAgyInstall } from '../hooks/useAgyInstall';
import { resetSignIn, useSignInPhase } from '../state/provider-sign-in-store';

interface Props {
  copy: AgyErrorCopy;
  onRetry?: () => void;
  /** The sign-in finished, with nobody pressing anything. Absent = the same as Try again. A form that can be changed meanwhile needs its own. */
  onSignedIn?: () => void;
  variant?: 'block' | 'inline';
}

export function AgyStartError({ copy, onRetry, onSignedIn = onRetry, variant = 'inline' }: Props) {
  const [reporting, setReporting] = useState(false);
  const agyInstall = useAgyInstall();
  if (copy.code === 'auth-required' && onSignedIn && getCapabilities().openExternal) return <AgyStartSignIn copy={copy} onSignedIn={onSignedIn} />;
  const retry = copy.canRetry ? onRetry : undefined;
  // WHY the fallback: ErrorState refuses an error with no action; a code that cannot be retried or reported still gets Report bug.
  const report = copy.canReport || !retry ? () => setReporting(true) : undefined;
  const actions = retry ? { onRetry: retry, ...(report ? { onReportBug: report } : {}) } : { onReportBug: () => setReporting(true) };
  // WHY Google's installer here, where the old button opened its install page: the chat starts again by itself once it is installed.
  // Only on the computer itself (a phone's install is refused: it would run on the computer, out of sight).
  const canInstall = copy.code === 'not-installed' && getCapabilities().openExternal;
  const installThenRetry = async () => { if (await agyInstall.install()) onRetry?.(); };
  const moreActions = canInstall ? [{ label: agyInstall.installing ? 'Installing…' : 'Install Antigravity', onClick: () => { void installThenRetry(); } }] : undefined;
  const failed = canInstall && agyInstall.error !== null;
  return (
    <>
      <ErrorState variant={variant} message={failed ? AGY_INSTALL_FAILED : copy.message} details={failed ? agyInstall.error || copy.details : copy.details}
        moreActions={moreActions} busy={agyInstall.installing} {...actions} />
      {reporting && <BugReportPopup open onClose={() => setReporting(false)} context={{ surface: 'Starting an Antigravity chat' }} />}
    </>
  );
}

/** Sign in with Google in place of the failed start; the start runs again by itself once it is done. */
function AgyStartSignIn({ copy, onSignedIn }: { copy: AgyErrorCopy; onSignedIn: () => void }) {
  const phase = useSignInPhase('antigravity').phase;
  const card = useSignInCard('antigravity', { expiredLine: copy.message, alreadyBack: false, signInLabel: 'Sign in with Google' });
  // WHY forget an earlier outcome first: Antigravity has just said nobody is signed in, whatever this run of the app saw before.
  useEffect(() => { resetSignIn('antigravity'); }, []);
  // WHY only after a wait seen HERE: an old "signed in" must not restart the chat in a loop. A sign-in begun in another chat counts too.
  const waited = useRef(false);
  useEffect(() => {
    if (phase === 'checking' || phase === 'waiting') waited.current = true;
    else if (phase === 'signed-in' && waited.current) { waited.current = false; onSignedIn(); }
  }, [phase, onSignedIn]);
  if (card.tone === 'success') return null; // the start is already running again
  return <Callout tone="danger" actions={card.buttons} details={card.details}>{card.line}</Callout>;
}
