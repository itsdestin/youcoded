import React, { useEffect, useRef, useState } from 'react';
import BrailleSpinner from './BrailleSpinner';
import { Button } from './ui';
import { ChatNoticeBubble } from './ChatNoticeBubble';
import { BugReportPopup } from './development/BugReportPopup';
import { useClaudeStatus } from './model/availability';
import { getCapabilities } from '../platform';
import { cancelSignIn, resetSignIn, startSignIn, useSignInPhase, type SignInProvider } from '../state/provider-sign-in-store';
import { recheckExpiredSignIns } from '../hooks/useExpiredSignIns';
import { AGY_HOST_LINE, AGY_SIGN_IN_LINE } from '../utils/agy-error-copy';

// The chat's cards for an expired sign-in and for no internet.

/** Words and buttons for one provider's sign-in flow, shared by Claude's and the
 *  ChatGPT/OpenRouter cards. */
export function useSignInCard(provider: SignInProvider, opts: {
  /** The sentence while nothing has been pressed. */
  expiredLine: string;
  /** Already signed in again (this run, or found on reopening). */
  alreadyBack: boolean;
  /** OpenRouter only: the paste-a-key way back. */
  onPasteKey?: () => void;
  /** Main label of the sign-in button. */
  signInLabel?: string;
  /** OpenRouter only: how the person connected; offers only that way back (unknown: both). */
  connectedVia?: 'key' | 'browser';
}) {
  const state = useSignInPhase(provider);
  const signIn = () => { void startSignIn(provider); };
  const back = state.phase === 'signed-in' || (state.phase === 'idle' && opts.alreadyBack);

  // No Continue button: the person's next message carries on.
  if (back) return { tone: 'success' as const, line: 'Sign in successful. Send another message to continue.' };
  switch (state.phase) {
    case 'checking':
    case 'waiting':
      // Same red card as the step before, so the style doesn't jump.
      return { tone: 'danger' as const,
        line: <span className="inline-flex items-center gap-2"><BrailleSpinner size="base" />Browser opened, please continue to sign in.</span>,
        buttons: <Button size="sm" onClick={() => cancelSignIn(provider)}>Cancel</Button> };
    case 'offline':
      // Only after the app's own check said so.
      return { tone: 'danger' as const, line: 'No internet connection. Connect, then try again.',
        buttons: <Button size="sm" onClick={signIn}>Try again</Button> };
    case 'failed':
      return { tone: 'danger' as const, line: 'Signing in failed.', details: state.message,
        buttons: <Button size="sm" onClick={signIn}>Try again</Button> };
    default:
      return {
        tone: 'danger' as const,
        line: opts.expiredLine,
        buttons: opts.connectedVia === 'key' && opts.onPasteKey ? (
          // Connected with a pasted key: the only way back.
          <Button size="sm" onClick={opts.onPasteKey}>Paste a new key</Button>
        ) : (
          <>
            {opts.connectedVia !== 'browser' && opts.onPasteKey && <Button size="sm" variant="secondary" onClick={opts.onPasteKey}>Paste a new key</Button>}
            {/* "Sign in", not "again", on every device. */}
            <Button size="sm" onClick={signIn}>{opts.signInLabel ?? 'Sign in'}</Button>
          </>
        ),
      };
  }
}

/**
 * Claude Code's "Login expired · Please run /login" reply, drawn as a card.
 *
 * Only the conversation's LATEST reply is live: an expiry further up the history
 * was fixed long ago, so it shows one quiet line and no buttons.
 */
export function ClaudeSignInNotice({ latest, words }: { latest: boolean; words?: string }) {
  // The card has no job once a message follows.
  if (!latest) return null;
  return <LiveClaudeSignInNotice words={words} />;
}

function LiveClaudeSignInNotice({ words }: { words?: string }) {
  const { status, refresh } = useClaudeStatus();
  const phase = useSignInPhase('claude').phase;
  const [reporting, setReporting] = useState(false);
  // A phone or browser cannot sign Claude Code in.
  const canSignIn = getCapabilities().openExternal;
  // Re-check for the gear's dot. A fresh expiry forgets an earlier "signed in",
  // only while status still reads expired (a remount after success keeps it).
  useEffect(() => {
    recheckExpiredSignIns();
    let alive = true;
    Promise.resolve(window.claude?.claudeCode?.status?.({ refresh: true }))
      .then((s: any) => { if (alive && s?.state === 'signed-in' && s.expired === true) resetSignIn('claude'); })
      .catch(() => { /* unknown: leave the card as it is */ });
    return () => { alive = false; };
  }, []);
  // Re-read so Settings and the model menu agree.
  useEffect(() => { if (phase === 'signed-in') refresh(); }, [phase, refresh]);
  // Signed in elsewhere since: say so. Never for an API key, which reads signed in while Claude refuses it.
  const alreadyBack = status?.state === 'signed-in' && !status.apiKey && status.expired !== true;
  const signedOut = status?.state === 'signed-out';
  const card = useSignInCard('claude', {
    expiredLine: signedOut ? 'Sign in to Claude to use this chat.' : 'Your Claude sign-in has expired.',
    alreadyBack,
  });
  if (status?.state === 'signed-in' && status.apiKey) {
    return (
      <>
        <ChatNoticeBubble tone="danger" line={`Claude didn't accept the API key set on ${canSignIn ? 'this' : 'your host'} computer.`} details={words}
          buttons={<Button size="sm" onClick={() => setReporting(true)}>Report bug</Button>} />
        <BugReportPopup open={reporting} onClose={() => setReporting(false)} context={{ surface: 'Chat', error: words }} />
      </>
    );
  }
  if (!canSignIn) {
    return <ChatNoticeBubble tone="danger" line={signedOut ? 'Sign in to Claude from your host computer to use this chat.' : `Your Claude sign-in has expired. ${HOST_LINE}`} />;
  }
  return <ChatNoticeBubble tone={card.tone} line={card.line} buttons={card.buttons} details={card.details} />;
}

/** A phone or browser: the sign-in must finish on the computer. */
const HOST_LINE = 'Sign in again from your host computer.';

/** How OpenRouter was connected ('key' | 'browser'), or undefined until read / when never recorded. */
function useOpenRouterConnectedVia(enabled: boolean): 'key' | 'browser' | undefined {
  const [via, setVia] = useState<'key' | 'browser' | undefined>(undefined);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    Promise.resolve(window.claude?.providers?.list?.())
      .then((rows: Array<{ id?: string; type?: string; connectedVia?: 'key' | 'browser' }> | undefined) => {
        const row = rows?.find((p) => p.id === 'openrouter' || p.type === 'openrouter');
        if (alive) setVia(row?.connectedVia);
      })
      .catch(() => { /* unknown: both ways are offered */ });
    return () => { alive = false; };
  }, [enabled]);
  return via;
}

/** The Settings card changed or re-read the Antigravity sign-in: chat cards in this window look again. */
export const AGY_ACCOUNT_EVENT = 'youcoded:antigravity-account';

/** Signed in by now, by any route? Re-checked on focus: nothing reports an outside sign-in. */
function useAgySignedIn(enabled: boolean): boolean {
  const [signedIn, setSignedIn] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const read = (refresh: boolean) => {
      Promise.resolve(window.claude?.antigravity?.status?.(refresh ? { refresh: true } : undefined))
        .then((s: any) => { if (alive && (s?.state === 'signed-in' || s?.state === 'signed-out')) setSignedIn(s.state === 'signed-in'); })
        .catch(() => { /* benign: an unread status proves nothing, so the card stays as it is */ });
    };
    read(false);
    const onFocus = () => read(true);
    const onAccount = () => read(false);
    window.addEventListener('focus', onFocus);
    window.addEventListener(AGY_ACCOUNT_EVENT, onAccount);
    return () => { alive = false; window.removeEventListener('focus', onFocus); window.removeEventListener(AGY_ACCOUNT_EVENT, onAccount); };
  }, [enabled]);
  return signedIn;
}

/** The ChatGPT / OpenRouter / Antigravity red card when the sign-in or key was refused. */
export function ProviderSignInCard({ provider, keyExpired, neverSignedIn, onPasteKey }: {
  provider: 'chatgpt' | 'openrouter' | 'antigravity';
  /** ChatGPT: there never was a sign-in (rather than one that ran out). */
  neverSignedIn?: boolean;
  /** OpenRouter: the key passed its own end date (rather than being refused). */
  keyExpired?: boolean;
  /** Older OpenRouter connections: offer both ways back. */
  onPasteKey?: () => void;
}) {
  const connectedVia = useOpenRouterConnectedVia(provider === 'openrouter');
  // Re-check for the gear's dot, and forget an earlier "signed in" only while still broken.
  useEffect(() => {
    recheckExpiredSignIns();
    let alive = true;
    const api = window.claude;
    const stillBroken = provider === 'chatgpt'
      ? Promise.resolve(api?.chatgpt?.status?.()).then((s: any) => s?.state === 'signed-out')
      : provider === 'antigravity' ? Promise.resolve(api?.antigravity?.status?.()).then((s: any) => s?.state === 'signed-out')
      : Promise.resolve(api?.providers?.list?.()).then((rows: any[]) => {
        const row = Array.isArray(rows) ? rows.find((p) => p?.id === 'openrouter' || p?.type === 'openrouter') : null;
        return !!row && row.health?.verdict !== 'verified';
      });
    stillBroken.then((broken: boolean) => { if (alive && broken) resetSignIn(provider); }).catch(() => { /* leave it */ });
    return () => { alive = false; };
  }, [provider]);
  const agySignedIn = useAgySignedIn(provider === 'antigravity' && getCapabilities().openExternal);
  const card = useSignInCard(provider, {
    connectedVia,
    expiredLine: provider === 'antigravity' ? AGY_SIGN_IN_LINE : provider === 'chatgpt' ? (neverSignedIn ? 'Sign in to ChatGPT to use this model.' : 'Your ChatGPT sign-in has expired.')
      : keyExpired ? 'Your OpenRouter key has expired.' : "OpenRouter didn't accept your key.",
    alreadyBack: agySignedIn,
    onPasteKey,
    signInLabel: provider === 'openrouter' ? 'Sign in with OpenRouter' : provider === 'antigravity' ? 'Sign in with Google' : undefined,
  });
  if (!getCapabilities().openExternal) {
    // Antigravity doesn't say whether there ever was a sign-in, so no "again".
    return <ChatNoticeBubble tone="danger" line={provider === 'antigravity' ? `${AGY_SIGN_IN_LINE} ${AGY_HOST_LINE}` : `${card.line} ${HOST_LINE}`} />;
  }
  return <ChatNoticeBubble tone={card.tone} line={card.line} buttons={card.buttons} details={card.details} />;
}

/** No internet, confirmed by the app's own check. */
export function NoInternetNotice({ onRetry }: { onRetry?: () => void }) {
  // Offline, the retry fails at once and this same card returns: the pause shows the press was taken.
  const [checking, setChecking] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const press = () => {
    setChecking(true);
    timer.current = setTimeout(() => { setChecking(false); onRetry?.(); }, RETRY_PAUSE_MS);
  };
  return (
    <ChatNoticeBubble tone="danger" line="No internet connection."
      buttons={onRetry ? <Button size="sm" onClick={press} disabled={checking}>{checking ? 'Checking…' : 'Try again'}</Button> : undefined} />
  );
}
const RETRY_PAUSE_MS = 800;

/**
 * Claude Code's connection-error reply on the latest turn. The app checks the
 * connection itself; only when that check says offline does the reply become the
 * No internet card. Otherwise it stays Claude Code's own words (`fallback`), so a
 * problem on Anthropic's side is never blamed on the user's connection.
 */
export function ClaudeConnectionNotice({ fallback }: { fallback: React.ReactNode }) {
  const [offline, setOffline] = useState(false);
  const [backOnline, setBackOnline] = useState(false);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let alive = true;
    Promise.resolve(window.claude?.network?.check?.())
      .then((r: { online?: boolean } | undefined) => { if (alive) setOffline(r?.online === false); })
      .catch(() => { /* a failed check proves nothing: keep Claude Code's own words */ });
    return () => { alive = false; };
  }, [nonce]);
  // Back online: nothing is re-sent for the person.
  if (backOnline) return <ChatNoticeBubble tone="success" line="You're back online." />;
  if (!offline) return <>{fallback}</>;
  return (
    <NoInternetNotice onRetry={() => {
      void Promise.resolve(window.claude?.network?.check?.()).then((r: { online?: boolean } | undefined) => {
        if (r?.online === false) { setNonce((n) => n + 1); return; }
        setBackOnline(true);
      });
    }} />
  );
}
