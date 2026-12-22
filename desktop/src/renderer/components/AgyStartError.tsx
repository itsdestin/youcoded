// The <ErrorState> for an Antigravity chat that would not start. Not signed in is
// fixable on the spot, so it gets the sign-in itself.
import React, { useEffect, useRef, useState } from 'react';
import type { AgyAccountStatus } from '../../shared/agy-account-types';
import { Callout, ErrorState } from './ui';
import { BugReportPopup } from './development/BugReportPopup';
import { useSignInCard } from './SignInNotices';
import { getCapabilities } from '../platform';
import { type AgyErrorCopy } from '../utils/agy-error-copy';
import { AGY_INSTALL_FAILED, AGY_INSTALL_PAGE, useAgyInstall } from '../hooks/useAgyInstall';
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
  const notInstalled = copy.code === 'not-installed' && getCapabilities().openExternal;
  // Only the computer knows whether YouCoded installs Antigravity there; until it says, Google's page.
  const [installHere, setInstallHere] = useState(false);
  useEffect(() => {
    if (!notInstalled) return;
    let live = true;
    const api = window.claude?.antigravity as { status?: () => Promise<AgyAccountStatus> } | undefined;
    void api?.status?.().then((s) => { if (live) setInstallHere(s.installHere === true); }, () => { /* benign: Google's page stays offered */ });
    return () => { live = false; };
  }, [notInstalled]);
  if (copy.code === 'auth-required' && onSignedIn && getCapabilities().openExternal) return <AgyStartSignIn copy={copy} onSignedIn={onSignedIn} />;
  const retry = copy.canRetry ? onRetry : undefined;
  // ErrorState refuses an error with no action, so the fallback is Report bug.
  const report = copy.canReport || !retry ? () => setReporting(true) : undefined;
  const actions = retry ? { onRetry: retry, ...(report ? { onReportBug: report } : {}) } : { onReportBug: () => setReporting(true) };
  // A phone's install is refused: it would run on the computer, out of sight.
  const canInstall = notInstalled && installHere;
  const installThenRetry = async () => { if (await agyInstall.install()) onRetry?.(); };
  const moreActions = canInstall ? [{ label: agyInstall.installing ? 'Installing…' : 'Install Antigravity', onClick: () => { void installThenRetry(); } }]
    : notInstalled ? [{ label: 'Open install page', onClick: () => { void window.claude.shell.openExternal(AGY_INSTALL_PAGE); } }] : undefined;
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
  // Forget any earlier outcome: Antigravity just said nobody is signed in.
  useEffect(() => { resetSignIn('antigravity'); }, []);
  // Only after a wait seen HERE: an old "signed in" must not restart in a loop.
  const waited = useRef(false);
  useEffect(() => {
    if (phase === 'checking' || phase === 'waiting') waited.current = true;
    else if (phase === 'signed-in' && waited.current) { waited.current = false; onSignedIn(); }
  }, [phase, onSignedIn]);
  if (card.tone === 'success') return null; // the start is already running again
  return <Callout tone="danger" actions={card.buttons} details={card.details}>{card.line}</Callout>;
}
