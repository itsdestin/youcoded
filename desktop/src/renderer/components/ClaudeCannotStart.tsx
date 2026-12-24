// Under the model picker of a new chat: why the Claude model shown cannot start, and the fix.
import { useEffect } from 'react';
import { getCapabilities } from '../platform';
import { resetSignIn, useSignInPhase } from '../state/provider-sign-in-store';
import { useSignInCard } from './SignInNotices';
import { Button, Callout } from './ui';

export function ClaudeCannotStart({ reason, onSignedIn, onManageModels }: {
  /** claudeUnavailableReason's words. */
  reason: string;
  onSignedIn(): void;
  onManageModels?: () => void;
}) {
  const card = useSignInCard('claude', { expiredLine: "Claude Code isn't signed in. Sign in, or choose another model.", alreadyBack: false });
  const { phase } = useSignInPhase('claude');
  // A "signed in" left over from earlier is stale by the time this shows, and would hide the button.
  useEffect(() => { resetSignIn('claude'); }, []);
  useEffect(() => {
    if (phase === 'signed-in') onSignedIn();
  }, [phase]); // eslint-disable-line react-hooks/exhaustive-deps

  if (reason === 'Claude Code not installed') {
    return (
      <Callout tone="info" actions={<Button size="sm" onClick={() => {
        if (onManageModels) onManageModels();
        else window.dispatchEvent(new CustomEvent('youcoded:open-model-providers'));
      }}>Install</Button>}>
        Claude Code isn&apos;t installed. Install it, or choose another model.
      </Callout>
    );
  }
  if (reason === 'Needs a computer') return <Callout tone="info">Claude Code needs a computer. Choose another model.</Callout>;
  // A phone or browser cannot sign Claude Code in.
  if (!getCapabilities().openExternal) return <Callout tone="info">Claude Code isn&apos;t signed in. Sign in from your host computer, or choose another model.</Callout>;
  if (card.tone === 'success') return null;
  return <Callout tone={card.tone} actions={card.buttons} details={card.details}>{card.line}</Callout>;
}
