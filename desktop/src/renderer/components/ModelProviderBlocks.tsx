import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { takeOpenRouterKeyRequest, onOpenRouterKeyRequest } from '../openrouter-key-request';
import { useEscClose } from '../hooks/use-esc-close';
import ProvidersSection from './ProvidersSection';
import LocalModelsSection from './LocalModelsSection';
import { OPENROUTER_CREDITS_URL, type OpenRouterSignInStatus, type ProviderHealth, type ProviderStatus } from '../../shared/provider-types';
import { chatGptPlanLabel, type ChatGptAccountStatus } from '../../shared/chatgpt-types';
import { claudePlanLabel } from '../../shared/claude-account-types';
import { useClaudeStatus } from './model/availability';
import { useClaudeInstall } from '../hooks/useClaudeInstall';
import { AnchorTip, Button, Callout, CARD_LEVEL_1, CARD_LEVEL_2, Dialog, ErrorState, FieldError, InputGroup, OneJobCard, OneJobHint, OneJobLabel, OneJobText, TextInput } from './ui';
import { plainMessage } from '../utils/ipc-error';
import BrailleSpinner from './BrailleSpinner';
import { PlanWindows, type PlanUsage } from './plan-windows';
import { invalidateProviderTypeCache } from '../hooks/use-provider-type';
import { getCapabilities } from '../platform';
import { startSignIn, cancelSignIn, releaseSignIn, useSignInReleased, markSignedIn, resetSignIn, forgetSignInTrouble, useSignInPhase, type SignInProvider } from '../state/provider-sign-in-store';
import { recheckExpiredSignIns } from '../hooks/useExpiredSignIns';
import { useScreenOpen, ScreenMark } from '../shoot-mode';
import { useUsageAccounts } from './usage/usage-live';
import { ChatGptExtras, UsageLine } from './usage/ChatGptExtras';
import { useUnsavedText } from './assistant-settings/unsaved-text';

// The provider cards of Settings → Assistant settings; assistant-settings/ gives each its own page.

// One row shape for every provider: name, muted status line, one action at right, optional plan bars. No green
// "connected" text or default-engine badge.
export function ProviderRow({ title, info, status, detail, notice, action, account, children, screen }: {
  title: string;
  /** `shoot` name of this card, so photo-only builds can scroll to it. */
  screen?: string;
  /** (i) explainer beside the name, inside the card. */
  info?: { label: string; body: React.ReactNode };
  status?: React.ReactNode;
  /** A problem is ONE notice box across the card's foot, fix buttons inside; the top-right buttons
   *  step aside while it shows. */
  notice?: ProviderNotice;
  /** Second line under the status; 'bad' for a reason the user must read. */
  detail?: { text: React.ReactNode; tone?: 'muted' | 'bad' } | null;
  action?: React.ReactNode;
  /** "My account" page URL. Pass only when signed in. */
  account?: string;
  children?: React.ReactNode;
}) {
  return (
    <div className={`${CARD_LEVEL_1} px-3 py-2.5`}>
      {screen && <ScreenMark name={screen} />}
      {/* items-start keeps the button on the title line. Stacks at phone width so buttons
          can't squeeze the name to zero. */}
      <div className="flex items-start gap-3 max-sm:flex-col">
        <div className="flex-1 min-w-0 max-sm:w-full">
          <p className="text-xs text-fg font-medium inline-flex items-center gap-1.5">
            {title}
            {info && <AnchorTip label={info.label} title={title}>{info.body}</AnchorTip>}
          </p>
          {status && <p className="text-2xs mt-0.5 text-fg-muted">{status}</p>}
        </div>
        {(account || (action && !notice?.actions)) && (
          <div className="shrink-0 flex items-center gap-1.5 max-sm:self-end max-sm:flex-wrap max-sm:justify-end max-sm:max-w-full">
            {account && (
              <Button variant="secondary" size="sm"
                onClick={() => void window.claude.shell.openExternal(account)}>
                My account
              </Button>
            )}
            {!notice?.actions && action}
          </div>
        )}
      </div>
      {/* The detail spans the whole card, under the buttons, so two buttons don't wrap it.
          Messages are plain or FieldError, never coloured body text. */}
      {detail && (
        detail.tone === 'bad'
          ? <FieldError as="p" size="2xs" className="mt-0.5">{detail.text}</FieldError>
          : <p className="text-2xs mt-0.5 text-fg-muted">{detail.text}</p>
      )}
      {notice && (
        <div className="mt-2">
          <Callout tone={notice.tone} actions={notice.actions} details={notice.details} compact>{notice.text}</Callout>
        </div>
      )}
      {children && <div className="mt-2.5">{children}</div>}
    </div>
  );
}

/** The Claude plan's windows from status:data. Subscribed here rather than threaded from App. */
function useClaudePlanUsage(): PlanUsage | null {
  const [usage, setUsage] = useState<PlanUsage | null>(null);
  useEffect(() => {
    const handler = window.claude.on.statusData((data: any) => {
      setUsage(data?.usage ?? null);
    });
    return () => { window.claude.off('status:data', handler); };
  }, []);
  return usage;
}

// ── Sign-in notices ──────────────────────────────────────────────────────────

/** "Nov 23" in the user's locale. */
function endsLabel(iso: string): string | null {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** Sign-in notice for a provider card: same words and buttons as the chat's (SignInNotices.tsx).
 *  Null when there is nothing to say. */
export function signInNotice(provider: SignInProvider, signIn: ReturnType<typeof useSignInPhase>, expired: boolean, canSignIn: boolean, expiredText: string): ProviderNotice {
  const { phase } = signIn;
  const again = () => void startSignIn(provider);
  // While waiting, the status line says so; nothing has gone wrong.
  if (phase === 'checking' || phase === 'waiting') return null;
  // Red like the other sign-in notices.
  if (phase === 'offline') return { tone: 'danger', text: 'No internet connection. Connect, then try again.', actions: <Button size="sm" onClick={again}>Try again</Button> };
  // Same words as the chat's sign-in card.
  if (signIn.phase === 'failed') return { tone: 'danger', text: 'Signing in failed.', details: signIn.message, actions: <Button size="sm" onClick={again}>Try again</Button> };
  if (!expired || phase === 'signed-in') return null;
  // A connected phone or browser cannot start the sign-in.
  if (!canSignIn) return { tone: 'danger', text: `${expiredText} Sign in again from your host computer.` };
  // "Sign in", not "Sign in again".
  return { tone: 'danger', text: expiredText, actions: <Button size="sm" onClick={again}>Sign in</Button> };
}

type ProviderNotice = { tone: 'warning' | 'danger'; text: React.ReactNode; details?: string; actions?: React.ReactNode } | null;

// ── 1. Claude Code ───────────────────────────────────────────────────────────

export function ClaudeCodeBlock({
  onOpenClaudePreferences,
  onCloseParent,
}: {
  onOpenClaudePreferences?: () => void;
  onCloseParent: () => void;
}) {
  // The LIVE sign-in, not setup's saved FirstRunState (stale after first launch, blind to
  // /logout). refresh() on mount skips main's 60s cache.
  const { status, refresh } = useClaudeStatus();
  useEffect(() => { refresh(); }, [refresh]);
  // Forget an old outcome so a NEW expiry shows its notice.
  useEffect(() => { resetSignIn('claude'); }, []);
  // Shared flow with the chat's card.
  const signIn = useSignInPhase('claude');
  const signInPhase = signIn.phase;
  useEffect(() => { if (signInPhase === 'signed-in') refresh(); }, [signInPhase, refresh]);
  const canSignIn = getCapabilities().openExternal;

  const signedIn = status?.state === 'signed-in';
  const expired = status?.state === 'signed-in' && status.expired === true;
  // Claude Code installs only when chosen, so a missing install is fixed here.
  const { installing, error: installError, install: installClaudeCode } = useClaudeInstall(refresh);

  // Same shape as the ChatGPT card: word status line (no glyphs), detail line, one action.
  let line: React.ReactNode = 'Checking…';
  let detail: { text: React.ReactNode; tone?: 'muted' | 'bad' } | null = null;
  if (status?.state === 'signed-in') {
    // API-key logins have no plan and usually no email: say the connection type.
    line = status.apiKey
      ? 'Connected with an Anthropic API key'
      // Expired must not claim "Signed in as".
      : expired ? 'Sign-in expired'
      : status.email ? `Signed in as ${status.email}` : 'Signed in with your Claude account';
    // When the sign-in ends, per Claude Code itself; a quiet line until it runs out.
    const ends = !expired && status.expiresAt ? endsLabel(status.expiresAt) : null;
    detail = status.apiKey ? { text: 'You pay for what you use — no plan limits.' }
      : expired ? null
      : { text: ends ? `${claudePlanLabel(status.plan)}. Sign-in expires ${ends}.` : claudePlanLabel(status.plan) };
  } else if (status?.state === 'signed-out') {
    line = 'Not signed in';
    detail = { text: "Your Claude plan's models, in YouCoded's assistant." };
  } else if (status?.state === 'not-installed') {
    // Say exactly what the probe found. Signing in is not the fix, and neither is restarting.
    line = installing ? 'Installing Claude Code…' : 'Claude Code is not installed';
    detail = installing
      ? { text: 'Then you can sign in with your Claude plan.' }
      : installError ? null : { text: 'Install it to use Claude models.' };
  } else if (status?.state === 'not-possible') {
    // iPhone cannot run Claude Code: nothing to install or sign in to.
    line = 'Runs on a computer';
    detail = { text: 'Claude Code can’t run on an iPhone. To use your Claude plan here, connect this iPhone to YouCoded on your computer.' };
  } else if (status?.state === 'unknown') {
    // Unknown: don't claim either way; it never blocks a model.
    line = "Signed-in state couldn't be read";
    detail = { text: 'Your models still work; this line will catch up.' };
  }
  // A sign-in under way (here or in chat) shows on the status line.
  if (signInPhase === 'checking' || signInPhase === 'waiting') {
    line = <span className="inline-flex items-center gap-1.5"><BrailleSpinner size="sm" />Waiting for the browser…</span>;
    detail = null;
  }
  // A slow sign-in check reads 'unknown' and nothing re-asks by itself: read again on coming back.
  const unknown = status?.state === 'unknown';
  useEffect(() => {
    if (!unknown) return;
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [unknown, refresh]);
  const claudeUsage = useClaudePlanUsage();
  const [signOutOpen, setSignOutOpen] = useState(false);
  // photo-only build: the mock defaults to signed-in, so Sign out is reachable.
  useScreenOpen('settings/assistant/cloud/claude-code/sign-out', () => setSignOutOpen(true));

  return (
    <>
      <ProviderRow
        title="Claude Code"
        info={{
          label: 'About Claude Code',
          body: (
            <>
              <p>
                Claude Code is Anthropic's AI coding agent — the engine YouCoded is built around. It can
                read your files, run commands, browse, and use tools. Every session runs through it
                unless you pick another provider below.
              </p>
              <p>
                You sign in with your Claude Pro or Max plan (or an Anthropic API key) — there's no extra
                account to create.
              </p>
            </>
          ),
        }}
        status={line}
        detail={detail}
        // Expired or in-progress sign-in: one notice with its fix inside.
        notice={signInNotice('claude', signIn, expired, canSignIn, 'Your Claude sign-in has expired.')}
        account={signedIn ? 'https://claude.ai/settings/usage' : undefined}
        action={
          <>
            {(signInPhase === 'checking' || signInPhase === 'waiting') && (
              <Button variant="secondary" size="sm" onClick={() => cancelSignIn('claude')}>Cancel</Button>
            )}

            {onOpenClaudePreferences && (
              <Button variant="secondary" size="sm" onClick={() => { onCloseParent(); onOpenClaudePreferences(); }}>
                Preferences
              </Button>
            )}
            {signedIn && (
              <Button variant="secondary" size="sm" onClick={() => setSignOutOpen(true)}>
                Sign out
              </Button>
            )}
            {/* Last, so the filled button sits at the right. */}
            {status?.state === 'signed-out' && canSignIn && signInPhase === 'idle' && (
              <Button size="sm" onClick={() => void startSignIn('claude')}>Sign in</Button>
            )}
            {unknown && signInPhase === 'idle' && (
              <Button variant="secondary" size="sm" onClick={refresh}>Check again</Button>
            )}
            {status?.state === 'not-installed' && !installError && (
              <Button variant="secondary" size="sm" onClick={installClaudeCode} disabled={installing}>
                {installing ? 'Installing…' : 'Install Claude Code'}
              </Button>
            )}
          </>
        }
      >
        {status?.state === 'not-installed' && installError && (
          <ErrorState variant="inline" message={installError.message} details={installError.details} onRetry={() => void installClaudeCode()} />
        )}
        {/* API-key logins have no windows. */}
        {status?.state === 'signed-in' && !status.apiKey && <PlanWindows usage={claudeUsage} />}
      </ProviderRow>

      {/* Claude Code owns its login and offers only the terminal's /logout, so this says where to go. */}
      <Dialog open={signOutOpen} onClose={() => setSignOutOpen(false)} title="Sign out of Claude Code" size="prompt" screen="settings/assistant/cloud/claude-code/sign-out">
        <div className="space-y-3 text-xs text-fg leading-relaxed">
          <p>
            Open any conversation, switch it to Terminal view, and type <code className="font-mono bg-inset px-1 rounded">/logout</code>.
            That signs Claude Code out on this computer.
          </p>
          <div className="flex justify-end pt-1">
            <Button variant="secondary" onClick={() => setSignOutOpen(false)}>Got it</Button>
          </div>
        </div>
      </Dialog>
    </>
  );
}

// ── 1b. ChatGPT ──────────────────────────────────────────────────────────────
// The user's own ChatGPT plan: a sign-in, not a key, so its own card. The (i) says OpenAI welcomes this but has
// not put it in its terms.

/** The `chatgpt` namespace, cast until it joins the typed bridge. */
function chatGptApi(): {
  status: () => Promise<ChatGptAccountStatus>;
  signIn: () => Promise<boolean>;
  cancelSignIn: () => Promise<boolean>;
  signOut: () => Promise<boolean>;
} {
  return window.claude.chatgpt;
}

export function ChatGptBlock() {
  useScreenOpen('settings/assistant/cloud/chatgpt', () => {}); // photo-only build: the card is on the Cloud page already
  // Kill switch: `YOUCODED_CHATGPT=0` reports supported:false and main refuses the models, so the
  // card must hide. `=== true` also hides it when the namespace is missing. Gated here because the
  // card is mounted straight onto the page.
  const supported = window.claude?.chatgpt?.supported === true;
  // OAuth needs a browser on the backend's device; remote clients can't.
  const canSignIn = getCapabilities().openExternal;
  const signIn = useSignInPhase('chatgpt');
  const signInPhase = signIn.phase;
  useEffect(() => { resetSignIn('chatgpt'); }, []); // a new expiry must not hide behind an old outcome
  const extras = useUsageAccounts()?.chatgpt; // a model's own limit and extra credits (computer only)
  const [status, setStatus] = useState<ChatGptAccountStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try { setStatus(await chatGptApi().status()); }
    catch (e) { setNote(plainMessage(e, 'Could not read the ChatGPT sign-in state.')); }
  }, []);
  // Read on mount and on every step of the shared sign-in (here or in chat).
  // Gated: a switched-off build must not call this IPC (plan-windows-other.test).
  useEffect(() => { if (!supported) return; void refresh(); }, [refresh, supported, signInPhase]);

  // Main's round starts a moment after the press, so the shared phase counts too.
  const released = useSignInReleased('chatgpt');
  const roundOpen = status?.state === 'waiting';
  const waiting = !released && (roundOpen
    || ((signInPhase === 'checking' || signInPhase === 'waiting') && status?.state !== 'signed-in' && status?.state !== 'blocked'));
  // What the card draws: a round the person came back from reads as not signed in.
  const view: ChatGptAccountStatus | null = released && roundOpen ? { state: 'signed-out' } : status;
  // It can still finish in the browser; then the chat's card hears of it too.
  useEffect(() => { if (released && status?.state === 'signed-in') markSignedIn('chatgpt'); }, [released, status?.state]);

  // A state change alters which provider rows exist; drop the cached copy
  // (hooks/use-provider-type.ts) so new sessions get plan chips. First read skipped.
  const lastState = useRef<ChatGptAccountStatus['state'] | null>(null);
  useEffect(() => {
    const next = status?.state ?? null;
    if (lastState.current !== null && next !== null && next !== lastState.current) invalidateProviderTypeCache();
    if (next !== null) lastState.current = next;
  }, [status?.state]);

  // Poll while the browser is open: nothing else reports completion.
  useEffect(() => {
    if (!waiting && !roundOpen) return;
    const t = setInterval(() => { void refresh(); }, 1000);
    return () => clearInterval(t);
  }, [waiting, roundOpen, refresh]);

  // Backing out in the browser sends nothing, so on return to the app stop waiting on a sign-in that
  // hasn't landed. Not cancelled: the person may only have come to fetch a password or a code, and
  // cancelling closes the browser's way back. The 8s floor and 2.5s grace protect a quick alt-tab.
  useEffect(() => {
    if (!waiting) return;
    const since = Date.now();
    let grace: ReturnType<typeof setTimeout> | undefined;
    const onBack = () => {
      if (document.visibilityState === 'hidden' || Date.now() - since < 8000) return;
      clearTimeout(grace);
      grace = setTimeout(async () => {
        try {
          const now = await chatGptApi().status();
          // The shared store's, or the chat's card would keep spinning.
          if (now.state === 'waiting') releaseSignIn('chatgpt');
        } catch { /* the 1s poll shows the truth */ }
        void refresh();
      }, 2500);
    };
    window.addEventListener('focus', onBack);
    document.addEventListener('visibilitychange', onBack);
    return () => {
      clearTimeout(grace);
      window.removeEventListener('focus', onBack);
      document.removeEventListener('visibilitychange', onBack);
    };
  }, [waiting, refresh]);

  const run = async (verb: () => Promise<boolean>, failText: string) => {
    setBusy(true);
    setNote(null);
    try {
      const ok = await verb();
      if (!ok) setNote(failText);
      // Sign out is the only verb here: a kept 'signed-in' outcome would leave the card with no Sign in button.
      else resetSignIn('chatgpt');
      await refresh();
      // A sign-out can leave the same state but still change main's rows.
      invalidateProviderTypeCache();
    } catch (e) {
      setNote(plainMessage(e, failText));
    } finally {
      setBusy(false);
    }
  };

  // The plan's list is otherwise re-read hourly, so a just-upgraded plan needs a way to ask.
  // Hidden where the bridge cannot do it (an older paired computer): never a dead button.
  const [checkingModels, setCheckingModels] = useState(false);
  const [refreshUnsupported, setRefreshUnsupported] = useState(false);
  const canRefresh = !refreshUnsupported && typeof window.claude?.providers?.refreshCatalog === 'function';
  const checkModels = async () => {
    setCheckingModels(true);
    setNote(null);
    try { await window.claude.providers.refreshCatalog(); }
    catch (e) {
      if ((e as { code?: unknown } | null)?.code === 'REMOTE_UNSUPPORTED') setRefreshUnsupported(true);
      else setNote(plainMessage(e, 'Could not check for new models.'));
    } finally { setCheckingModels(false); }
  };

  // Word status line (no glyphs), plus a detail line where needed.
  let line: React.ReactNode = 'Checking…';
  let detail: { text: React.ReactNode; tone?: 'muted' | 'bad' } | null = null;
  // The official sign-in route can't read plan name or usage.
  const official = view?.state === 'signed-in' && view.route === 'official';
  if (view?.state === 'signed-in') {
    // Email and plan on separate lines: together they wrap beside the button.
    line = `Signed in as ${view.email}`;
    // Official route: no plan line and nothing in its place.
    detail = official ? null : { text: chatGptPlanLabel(view.plan) };
  } else if (view?.state === 'blocked') {
    // OpenAI's words verbatim.
    line = `Signed in as ${view.email}`;
    detail = { text: view.reason, tone: 'bad' };
  } else if (view?.state === 'signed-out' && view.expired) {
    // Refused renewal reads as expired, not never signed in.
    line = 'Sign-in expired';
  } else if (view?.state === 'signed-out' && view.reauth) {
    // A sign-in made the old way is asked for once more.
    line = 'Sign in again';
    detail = { text: 'ChatGPT sign-in has changed. Sign in once more to keep using your plan here.' };
  } else if (view?.state === 'signed-out') {
    line = 'Not signed in';
    detail = { text: "Your plan's models, in YouCoded's assistant." };
  }

  if (waiting) {
    line = <span className="inline-flex items-center gap-1.5"><BrailleSpinner size="sm" />Waiting for the browser…</span>;
    detail = null;
  }

  // One action per state: sign-in is primary, the rest outline.
  const action = waiting ? (
    // The store's cancel also tells main; the next poll reads the result.
    <Button variant="secondary" size="sm" onClick={() => cancelSignIn('chatgpt')}>
      Cancel
    </Button>
  ) : view?.state === 'signed-in' || view?.state === 'blocked' ? (
    <Button variant="secondary" size="sm" disabled={busy}
      onClick={() => void run(() => chatGptApi().signOut(), 'Could not sign out.')}>
      Sign out
    </Button>
  ) : canSignIn && !(view?.state === 'signed-out' && view.expired) && signInPhase === 'idle' ? (
    // The shared flow checks the connection before opening the browser.
    <Button size="sm" disabled={busy || !view} onClick={() => void startSignIn('chatgpt')}>
      Sign in with ChatGPT
    </Button>
  ) : null;

  if (!supported) return null;

  return (
    <>
      <ProviderRow
        screen="settings/assistant/cloud/chatgpt"
        title="ChatGPT"
        info={{
          label: 'About ChatGPT sign-in',
          body: official ? (
            <>
              <p>
                Sign in with your ChatGPT account and YouCoded's assistant can use the models your
                plan includes, with no API key and nothing extra to pay. It uses OpenAI's own
                sign-in for apps, which needs a Plus or Pro plan.
              </p>
              <p>
                How much of your plan YouCoded may use, and how much is left, is on ChatGPT's usage
                page (ChatGPT Settings → Usage).
              </p>
            </>
          ) : (
            <>
              <p>
                Sign in with your ChatGPT account and YouCoded's assistant can use the models your
                plan includes — GPT-5.6 and the rest — with no API key and nothing extra to pay.
              </p>
              <p>
                It runs on your plan's limits: a five-hour window and a weekly one, the same ones
                the Codex app uses. The bars under the row, the usage card and the status bar show
                how much is left.
              </p>
              <p>
                OpenAI has publicly welcomed apps like this using your plan, but it is not written
                into their terms yet. If OpenAI ever turns it off, this row will say so plainly and
                everything else in the app keeps working.
              </p>
            </>
          ),
        }}
        status={line}
        // Blocked: reason and Sign out in one danger box.
        detail={note ? { text: note, tone: 'bad' } : view?.state === 'blocked' ? null : detail}
        // No button inside the box (it doubled its height); Sign out stays at the top.
        notice={view?.state === 'blocked' && !note ? { tone: 'danger', text: view.reason }
          : signInNotice('chatgpt', signIn, view?.state === 'signed-out' && view.expired === true, canSignIn, 'Your ChatGPT sign-in has expired.')
            ?? (view?.state === 'signed-out' && !canSignIn ? { tone: 'warning', text: 'To connect ChatGPT, sign in on the host device.' } : null)}
        // My account stays; Manage usage lives only on the limit message.
        account={view?.state === 'signed-in' || view?.state === 'blocked' ? 'https://chatgpt.com/#settings/Account' : undefined}
        action={action}
      >
        {/* No bars on the official route; an empty component would leave a blank strip. */}
        {view?.state === 'signed-in' && (!official || canRefresh) && (
          <div className="space-y-2">
            {!official && (
              <>
                <PlanWindows usage={view.usage} />
                <ChatGptExtras extras={extras} />
              </>
            )}
            {canRefresh && (
              <div className="flex justify-end">
                <Button variant="secondary" size="sm" disabled={checkingModels} onClick={() => void checkModels()}>
                  {checkingModels ? 'Checking for new models…' : 'Check for new models'}
                </Button>
              </div>
            )}
          </div>
        )}
      </ProviderRow>
    </>
  );
}

// ── 2. OpenRouter ────────────────────────────────────────────────────────────

/** "Sep 19" in the user's locale. */
function shortDate(iso: string | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** Words for what OpenRouter last answered about the saved key: a saved key is not a working one. */
function openRouterKeyWords(health: ProviderHealth | undefined): {
  status: string | null; detail: { text: string; tone?: 'muted' | 'bad' } | null; broken: boolean; unchecked?: boolean;
} {
  if (!health) return { status: 'Checking…', detail: null, broken: false };
  // A working key shows no status.
  if (health.verdict === 'verified') return { status: null, detail: null, broken: false };
  if (health.verdict === 'unchecked') {
    return {
      status: 'Key saved — not checked yet',
      // Short enough for one line beside its buttons.
      detail: { text: 'Key saved, not checked yet.' },
      broken: false,
      unchecked: true,
    };
  }
  switch (health.reason) {
    case 'openrouter-key-expired': {
      const day = shortDate(health.expiresAt);
      return {
        status: 'Key expired',
        // One short line.
        detail: { text: `This key expired${day ? ` on ${day}` : ''}.`, tone: 'bad' },
        broken: true,
      };
    }
    case 'openrouter-wrong-key-type':
      return {
        status: 'Wrong kind of key',
        detail: { text: "This kind of key can't run models.", tone: 'bad' },
        broken: true,
      };
    case 'openrouter-forbidden':
      return {
        status: 'Key refused',
        detail: { text: 'OpenRouter refused this key.', tone: 'bad' },
        broken: true,
      };
    default:
      return {
        status: 'Key not accepted',
        detail: { text: "OpenRouter didn't accept this key.", tone: 'bad' },
        broken: true,
      };
  }
}

/** `openrouter` sign-in namespace, cast like `chatgpt`. */
function openRouterSignInApi(): {
  supported?: boolean;
  status: () => Promise<OpenRouterSignInStatus>;
  signIn: () => Promise<boolean>;
  cancelSignIn: () => Promise<boolean>;
} | undefined {
  return window.claude?.openrouter;
}

export function OpenRouterBlock() {
  useScreenOpen('settings/assistant/cloud/openrouter', () => {}); // photo-only build: the card is on the Cloud page already
  // Builtin provider id 'openrouter'. undefined = not read yet, null = not found.
  const [openrouter, setOpenrouter] = useState<ProviderStatus | null | undefined>(undefined);
  const [loadFailed, setLoadFailed] = useState(false);
  const [connectOpen, setConnectOpen] = useState(false);
  // photo-only build: the paste-a-key modal.
  useScreenOpen('settings/assistant/cloud/openrouter/key', () => setConnectOpen(true));
  // A chat error card's "Paste a new key" opens the box (openrouter-key-request.ts).
  useEffect(() => {
    if (takeOpenRouterKeyRequest()) setConnectOpen(true);
    return onOpenRouterKeyRequest(() => { if (takeOpenRouterKeyRequest()) setConnectOpen(true); });
  }, []);
  // Sign in is offered only where supported: remote clients keep just paste-a-key.
  const signInSupported = openRouterSignInApi()?.supported === true;
  const [signIn, setSignIn] = useState<OpenRouterSignInStatus>({ state: 'idle' });

  const refresh = useCallback(async () => {
    try {
      const list = await window.claude.providers.list() as ProviderStatus[];
      setOpenrouter(list.find((p) => p.id === 'openrouter' || p.type === 'openrouter') ?? null);
      setLoadFailed(false);
    } catch {
      // Keep the last row. With none, say the read failed: "Not connected" would be a guess.
      setLoadFailed(true);
    }
  }, []);
  // Opening the page checks the key (no credit spent), so no Test button is needed.
  useEffect(() => {
    void (async () => {
      await refresh();
      try {
        const list = await window.claude.providers.list() as ProviderStatus[];
        const row = list.find((p) => p.id === 'openrouter' || p.type === 'openrouter');
        if (row?.hasKey) { await window.claude.providers.test(row.id); await refresh(); }
      } catch { /* the stored verdict stays on screen */ }
    })();
  }, [refresh]);

  // The sign-in is the shared store's (one with the chat's card, so Cancel here ends it there too).
  // Main's status is also read, for a round opened elsewhere and for why the last one failed.
  const shared = useSignInPhase('openrouter');
  useEffect(() => { forgetSignInTrouble('openrouter'); }, []);
  const readSignIn = useCallback(async () => {
    try { setSignIn(await openRouterSignInApi()!.status()); } catch { /* keep the last state */ }
  }, []);
  useEffect(() => { if (signInSupported) void readSignIn(); }, [signInSupported, readSignIn, shared.phase]);
  const waiting = shared.phase === 'checking' || shared.phase === 'waiting' || signIn.state === 'waiting';
  // Poll while the browser is open; afterwards re-read the row and drop cached provider types.
  const wasWaiting = useRef(false);
  useEffect(() => {
    if (waiting) {
      wasWaiting.current = true;
      if (!signInSupported) return;
      const t = setInterval(() => { void readSignIn(); }, 1000);
      return () => clearInterval(t);
    }
    if (wasWaiting.current) {
      wasWaiting.current = false;
      void refresh();
      invalidateProviderTypeCache();
      recheckExpiredSignIns(); // the gear's dot rechecks once sign-in ends
    }
  }, [waiting, signInSupported, readSignIn, refresh]);

  const offline = shared.phase === 'offline';
  const failure = shared.phase === 'failed' ? shared.message
    : shared.phase !== 'signed-in' && signIn.state === 'failed' ? signIn.message : null;
  const signInAgain = () => void startSignIn('openrouter');
  // "Try again" runs the page-open check.
  const retest = async () => {
    try { if (openrouter?.id) await window.claude.providers.test(openrouter.id); } catch { /* the verdict below says what happened */ }
    await refresh();
  };

  // Only OpenRouter's own answer for the saved key is ever shown (main/usage-service.ts).
  const balance = useUsageAccounts()?.openrouter;
  const connected = openrouter?.hasKey === true;
  const words = openRouterKeyWords(openrouter?.health);
  const unread = loadFailed && openrouter === undefined;

  return (
    <>
      {/* Same row as the cards above. */}
      <div>
        <ProviderRow
          screen="settings/assistant/cloud/openrouter"
          title="OpenRouter"
          info={{
            label: 'About OpenRouter',
            body: (
              <>
                <p>
                  OpenRouter is one service that reaches hundreds of AI models — GPT, Gemini, Llama, and many
                  more — from different companies.
                </p>
                <p>
                  Instead of making a separate account with each one, you get one API key and YouCoded routes
                  your sessions through it. You pay OpenRouter directly for what you use. You can also add keys
                  from other AI companies, or your own server’s address, below.
                </p>
                <p>
                  Signing in makes a key named YouCoded in your OpenRouter account. Signing in again makes a
                  new one; old ones stay on OpenRouter's Keys page until you delete them there.
                </p>
              </>
            ),
          }}
          status={waiting ? (
            <span className="inline-flex items-center gap-1.5">
              <BrailleSpinner size="sm" />
              Waiting for the browser…
            </span>
          ) : unread ? null : openrouter === undefined ? 'Checking…'
            // A key problem is said only in the notice below.
            : connected ? (words.broken || words.unchecked ? null : words.status) : 'Not connected'}
          // No account to visit with a refused key.
          account={connected && !waiting && !words.broken ? OPENROUTER_CREDITS_URL : undefined}
          detail={waiting ? null
            : failure ? { text: failure, tone: 'bad' }
            : null}
          // A broken key is a danger box with the way back in; an unchecked one a warning box.
          notice={offline && !waiting ? { tone: 'danger', text: 'No internet connection. Connect, then try again.',
              actions: <Button size="sm" onClick={signInAgain}>Try again</Button> }
            : waiting || !connected || !(words.broken || words.unchecked) || !words.detail ? null : {
            tone: words.broken ? 'danger' : 'warning',
            text: words.detail.text,
            actions: words.broken ? (signInSupported ? (
              // Offer only the way it was connected, when recorded.
              openrouter?.connectedVia === 'key' ? (
                <Button size="sm" onClick={() => setConnectOpen(true)}>API Key</Button>
              ) : openrouter?.connectedVia === 'browser' ? (
                <Button size="sm" onClick={signInAgain}>Sign in with OpenRouter</Button>
              ) : (
              <>
                <Button variant="secondary" size="sm" onClick={() => setConnectOpen(true)}>API Key</Button>
                <Button size="sm" onClick={signInAgain}>Sign in with OpenRouter</Button>
              </>
              )
            ) : (
              <Button size="sm" onClick={() => setConnectOpen(true)}>Replace key</Button>
            )) : (
              <>
                <Button variant="secondary" size="sm" onClick={() => setConnectOpen(true)}>Replace key</Button>
                <Button size="sm" onClick={() => void retest()}>Try again</Button>
              </>
            ),
          }}
          action={unread ? null : waiting ? (
            <Button variant="secondary" size="sm" onClick={() => cancelSignIn('openrouter')}>
              Cancel
            </Button>
          ) : signInSupported && (!connected || words.broken) ? (
            // API Key opens the paste window, Sign in the browser; a refused key with a recorded
            // method offers only that one.
            connected && words.broken && openrouter?.connectedVia === 'key' ? (
              <Button size="sm" onClick={() => setConnectOpen(true)}>API Key</Button>
            ) : connected && words.broken && openrouter?.connectedVia === 'browser' ? (
              <Button size="sm" onClick={signInAgain}>Sign in with OpenRouter</Button>
            ) : (
            <>
              <Button variant="secondary" size="sm" onClick={() => setConnectOpen(true)}>
                API Key
              </Button>
              <Button size="sm" onClick={signInAgain}>
                Sign in with OpenRouter
              </Button>
            </>
            )
          ) : connected ? (
            // A refused key makes Replace key primary.
            <Button variant={words.broken ? 'primary' : 'secondary'} size="sm" onClick={() => setConnectOpen(true)}>
              Replace key
            </Button>
          ) : (
            <Button size="sm" onClick={() => setConnectOpen(true)}>
              Connect to OpenRouter
            </Button>
          )}
        >
          {unread ? <ErrorState variant="inline" message="Couldn't load your OpenRouter connection." onRetry={() => void refresh()} />
            : connected && !waiting && !words.broken && balance
              ? <UsageLine label={balance.limitedBy === 'key' ? "Left on this key's limit" : 'Credit left'} value={`$${balance.balanceUsd.toFixed(2)}`} />
              : null}
        </ProviderRow>
      </div>

      {/* Direct keys and custom endpoints, as same-level cards with no heading. */}
      <ProvidersSection embedded="cloud" />

      {connectOpen && openrouter && (
        <ConnectOpenRouterModal
          providerId={openrouter.id}
          hasKey={connected}
          onClose={() => setConnectOpen(false)}
          onSaved={refresh}
        />
      )}
    </>
  );
}

// The connect steps plus key box, above the Model Providers popup. Verifies before closing.
function ConnectOpenRouterModal({
  providerId, hasKey, onClose, onSaved,
}: {
  providerId: string;
  hasKey: boolean;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  useEscClose(true, onClose);
  const [keyDraft, setKeyDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ tone: 'ok' | 'bad'; text: string } | null>(null);
  // Cancel, Escape and the close button all unmount this: a check still running then must not save.
  const closed = useRef(false);
  useEffect(() => { closed.current = false; return () => { closed.current = true; }; }, []);

  const save = async () => {
    const value = keyDraft.trim();
    if (!value) return;
    setBusy(true);
    setNote(null);
    try {
      // Check BEFORE saving, so a mistyped replacement can't overwrite a working key.
      const res: any = await window.claude.providers.test(providerId, value);
      if (closed.current) return;
      if (res?.verdict === 'rejected') {
        setNote({ tone: 'bad', text: res?.message ?? "OpenRouter didn't accept this key." });
        return;
      }
      await window.claude.providers.setKey(providerId, value);
      await onSaved();
      recheckExpiredSignIns(); // a new key can clear the gear's red dot
      if (res?.ok) {
        markSignedIn('openrouter');
        setNote({ tone: 'ok', text: res?.message ?? 'Connected.' });
        setKeyDraft('');
        setTimeout(onClose, 700); // brief success flash, then close
      } else {
        // Offline: saved but unproven, so stay open and say so.
        setNote({ tone: 'bad', text: res?.message ?? "Saved, but OpenRouter couldn't be reached to check it." });
      }
    } catch (e) {
      setNote({ tone: 'bad', text: plainMessage(e, 'Could not save the key.') });
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <>
      <Dialog
        open
        onClose={onClose}
        layer={3}
        size="panel"
        title={hasKey ? 'Replace OpenRouter key' : 'Connect OpenRouter'}
        scrollBody={false}
        screen="settings/assistant/cloud/openrouter/key"
      >
        <div className="p-4 space-y-3">
          {/* Shared one-job card, matching Rename session and Pick a handle. Buttons stack (popup is
              narrow), so not an InputGroup. */}
          <OneJobCard actions={<>
            <Button onClick={() => void save()} disabled={busy || keyDraft.trim().length === 0}>
              {busy ? 'Connecting…' : 'Connect'}
            </Button>
            <Button variant="secondary" onClick={onClose}>Cancel</Button>
          </>}>
            <div>
              <OneJobLabel htmlFor="openrouter-key">API key</OneJobLabel>
              <TextInput
                id="openrouter-key"
                type="password"
                autoFocus
                value={keyDraft}
                onChange={(e) => setKeyDraft(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void save(); }}
                placeholder="Paste your OpenRouter API key"
                className="w-full"
              />
              {/* Plain or FieldError, never coloured body text. */}
              {note && (
                note.tone === 'ok'
                  ? <OneJobHint>{note.text}</OneJobHint>
                  : <FieldError as="p" className="mt-1.5">{note.text}</FieldError>
              )}
            </div>
            {/* Steps sit under the box, so step 3 says "above". */}
            <OneJobText under>
              <ol className="space-y-1 list-decimal pl-4">
                <li>
                  Create a free account at{' '}
                  <button
                    onClick={() => void window.claude.shell.openExternal('https://openrouter.ai')}
                    className="text-accent hover:underline"
                  >
                    openrouter.ai
                  </button>
                  .
                </li>
                <li>Add a little credit and create an API key.</li>
                <li>Paste the key above and press Connect.</li>
              </ol>
            </OneJobText>
          </OneJobCard>
        </div>
      </Dialog>
    </>,
    document.body,
  );
}

// ── 3. Local Models ──────────────────────────────────────────────────────────

export const LOCAL_MODELS_INFO = {
  label: 'About local models',
  body: (
    <>
      <p>
        Local models run entirely on this computer — no internet, no account, and no per-use cost.
        YouCoded downloads the model file and runs it with a bundled engine.
      </p>
      <p>
        Bigger, smarter models need more memory (RAM), and a good graphics card (GPU) makes them
        faster. Each model below shows whether it should run well on your hardware.
      </p>
    </>
  ),
};

export function LocalModelsBlock() {
  const [providersChanged, setProvidersChanged] = useState(0);
  // Check again also re-tests the saved apps below, not only the ones not added yet.
  const [recheck, setRecheck] = useState(0);
  return (
    <section>
      <LocalModelsSection onProvidersChanged={() => setProvidersChanged((n) => n + 1)} onCheckAgain={() => setRecheck((n) => n + 1)} />
      {/* Custom endpoints on this computer (Ollama, LM Studio) file here. */}
      <div className="mt-2">
        <ProvidersSection embedded="local" reloadKey={providersChanged} recheck={recheck} />
      </div>
    </section>
  );
}

// ── 4. Search Providers ──────────────────────────────────────────────────────

// NOT model providers: Tavily/Exa keys live on their own search:* IPC and SecretsStore, outside
// ProviderRegistry. Search works with no key; a key makes it faster and more reliable.
type SearchBackendId = 'tavily' | 'exa';

// Why add a key, and the signup URL. No tiers or quotas: they change.
const SEARCH_BACKEND_META: Record<SearchBackendId, { hint: string; url: string }> = {
  tavily: { hint: 'Web search made for AI — with a key, it is used first.', url: 'https://tavily.com' },
  exa: { hint: 'Web search made for AI — works free without a key; a key gets you more.', url: 'https://exa.ai' },
};

const WEB_SEARCH_INFO = {
  label: 'About web search',
  body: (
    <>
      <p>
        When Claude searches the web, YouCoded runs the search itself — no extra account needed.
        It works right away, for free, using public search services.
      </p>
      <p>
        Adding a free Tavily or Exa API key is optional. It makes web search faster and more
        reliable, especially when the free services are busy. Your key is stored encrypted on this
        computer and never leaves it.
      </p>
    </>
  ),
};

export function SearchProvidersBlock() {
  const [rows, setRows] = useState<Array<{ id: SearchBackendId; label: string; hasKey: boolean }>>([]);
  // Only one key input open at a time.
  const [editing, setEditing] = useState<SearchBackendId | null>(null);
  // In-flight key text: cleared on save/cancel, never logged, persisted only via search.setKey.
  const [draft, setDraft] = useState('');
  useUnsavedText(editing !== null && !!draft.trim());
  const [testMsg, setTestMsg] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [busy, setBusy] = useState(false);

  // hasKey comes only from list(). A failed read keeps rows on screen and shows the failure.
  const [loadError, setLoadError] = useState<string | null>(null);
  const refresh = useCallback(() => window.claude.search?.list()
    .then((r: Array<{ id: SearchBackendId; label: string; hasKey: boolean }>) => { setRows(r); setLoadError(null); })
    .catch((e: unknown) => setLoadError(plainMessage(e, 'the list did not come back'))), []);
  useEffect(() => { void refresh(); }, [refresh]);

  // Counts saves; Cancel and unmount move it on, so a check they abandoned never saves its key.
  const attempt = useRef(0);
  useEffect(() => () => { attempt.current++; }, []);
  const cancelEdit = () => { attempt.current++; setBusy(false); setEditing(null); setDraft(''); };

  const openEditor = (id: SearchBackendId) => {
    setEditing(id);
    setDraft('');
    // Drop a stale test note.
    setTestMsg((m) => { const n = { ...m }; delete n[id]; return n; });
  };

  const save = async (id: SearchBackendId) => {
    const key = draft.trim();
    if (!key) return;
    setBusy(true);
    const mine = ++attempt.current;
    try {
      // The invoke (and setKey) can reject, so catch. Save only if the test passed.
      const res = await window.claude.search.test(id, key) as { ok: boolean; message: string };
      if (attempt.current !== mine) return;
      if (!res.ok) {
        setTestMsg((m) => ({ ...m, [id]: { ok: false, text: res.message } }));
        return; // keep the input open with the rejection message
      }
      await window.claude.search.setKey(id, key);
      // "Key saved" is the confirmation; drop the ok note.
      setTestMsg((m) => { const n = { ...m }; delete n[id]; return n; });
      setDraft('');
      setEditing(null);
      void refresh();
    } catch (e) {
      if (attempt.current !== mine) return;
      setTestMsg((m) => ({ ...m, [id]: { ok: false, text: plainMessage(e, "Couldn't reach the search service.") } }));
    } finally {
      if (attempt.current === mine) setBusy(false);
    }
  };

  const remove = async (id: SearchBackendId) => {
    setBusy(true);
    try {
      await window.claude.search.removeKey(id);
      setTestMsg((m) => { const n = { ...m }; delete n[id]; return n; });
      void refresh();
    } catch (e) {
      setTestMsg((m) => ({ ...m, [id]: { ok: false, text: plainMessage(e, "Couldn't reach the search service.") } }));
    } finally {
      setBusy(false);
    }
  };

  // One card; backend rows one surface deeper.
  return (
    <section className={`${CARD_LEVEL_1} px-3 py-2.5`}>
      <div className="flex items-center gap-1.5">
        <p className="text-xs text-fg font-medium">Web search</p>
        <AnchorTip label={WEB_SEARCH_INFO.label} title="Web search">{WEB_SEARCH_INFO.body}</AnchorTip>
      </div>

      <p className="text-3xs text-fg-muted leading-relaxed mb-1.5">
        Web search works for free with no setup. Add an optional key to make it faster and more reliable.
      </p>

      {loadError && (
        <ErrorState variant="inline" className="mb-1.5" message={`Couldn't load the search options: ${loadError}`} onRetry={() => { void refresh(); }} />
      )}
      <div className="space-y-1.5">
        {rows.map((row) => {
          const meta = SEARCH_BACKEND_META[row.id];
          const isEditing = editing === row.id;
          const note = testMsg[row.id];
          return (
            <div key={row.id} className={`${CARD_LEVEL_2} px-2.5 py-2`}>
              <div className="flex items-center gap-3">
                <div className="flex-1 min-w-0">
                  <p className="text-xs text-fg font-medium">{row.label}</p>
                  <p className="text-3xs text-fg-muted">{meta.hint}</p>
                </div>
                {row.hasKey ? (
                  <div className="flex items-center gap-1.5 shrink-0">
                    {/* Success lines carry no colour. */}
                    <span className="text-3xs font-medium text-fg-muted">Key saved</span>
                    {/* Deletes a stored key, so red outline. */}
                    <Button variant="danger-outline" size="sm" onClick={() => void remove(row.id)} disabled={busy}>
                      Remove
                    </Button>
                  </div>
                ) : !isEditing ? (
                  // Disabled during any save/remove, which would clobber a newly opened editor.
                  <Button size="sm" onClick={() => openEditor(row.id)} disabled={busy} className="shrink-0">
                    Add key
                  </Button>
                ) : null}
              </div>

              {isEditing && !row.hasKey && (
                <div className="mt-2 space-y-2">
                  {/* Save sits inside the field (one action per field). */}
                  <InputGroup className="w-full">
                    <InputGroup.Field
                      type="password"
                      autoFocus
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void save(row.id); }}
                      placeholder={`Paste your ${row.label} API key`}
                      aria-label={`${row.label} API key`}
                    />
                    <Button size="sm" onClick={() => void save(row.id)} disabled={busy || draft.trim().length === 0}>
                      {busy ? 'Checking…' : 'Save'}
                    </Button>
                  </InputGroup>
                  <div className="flex items-center justify-between gap-2">
                    <button
                      onClick={() => void window.claude.shell.openExternal(meta.url)}
                      className="text-3xs text-accent hover:underline"
                    >
                      Get a free key
                    </button>
                    <Button variant="secondary" size="sm" onClick={cancelEdit}>
                      Cancel
                    </Button>
                  </div>
                </div>
              )}

              {/* FieldError: no coloured body text. */}
              {note && (
                note.ok
                  ? <p className="text-3xs mt-2 text-fg-muted">{note.text}</p>
                  : <FieldError as="p" className="mt-2">{note.text}</FieldError>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
