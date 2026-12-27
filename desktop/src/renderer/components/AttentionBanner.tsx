import type { SessionProvider } from '../../shared/types';
import React from 'react';
import type { AttentionState } from '../state/chat-types';
import BrailleSpinner from './BrailleSpinner';
import { Button } from './ui';
import { isAgyLimitMessage } from '../../shared/agy-usage';
import { CHATGPT_MANAGE_USAGE_LINK, CHATGPT_UPGRADE_URL, isChatGptAppLimitMessage, isChatGptLimitMessage } from '../../shared/chatgpt-types';
import { OPENROUTER_CREDITS_URL } from '../../shared/provider-types';
import { useSecondsTick } from '../hooks/useSecondsTick';
import { deviceNoun } from '../platform';
import { errorCardCopy, billingUrl, providerName, type ErrorCardAction } from './error-card-copy';
import { BugReportPopup } from './development/BugReportPopup';
import { EndedReport } from './MovedGate';
import { ChatNoticeBubble, ChatNoticeShell, NOTICE_RING } from './ChatNoticeBubble';
import { NoInternetNotice, ProviderSignInCard } from './SignInNotices';
import { AGY_SIGN_IN_REQUIRED } from '../../shared/agy-errors';
import { requestOpenRouterKeyBox } from '../openrouter-key-request';

// Banner shown in place of ThinkingIndicator when the classifier (or a
// process-exit event) concludes chat view is out of sync with what the user
// would see in Terminal view. Copy is keyed off AttentionState — keep it
// short and point the user at Terminal view when the state is ambiguous.

interface Props {
  state: Exclude<AttentionState, 'ok'>;
  /** Anthropic API request ID for the last assistant turn, if any.
   *  Rendered only when state is 'error' or 'session-died' for support correlation. */
  anthropicRequestId?: string | null;
  /** Provider error text (native runtime). When state==='error' this takes
   *  precedence over the generic COPY line. */
  errorMessage?: string | null;
  /** Which known failure errorMessage is, when main could tell — picks the
   *  card's action button (see OPEN_SETTINGS_CODES / the Add credit case). */
  errorCode?: string | null;
  /** Stalled card only: re-run the parked step. NOT a re-send of the user's
   *  message — every completed tool call earlier in the turn stays put. */
  onRetry?: () => void;
  /** Opens Settings → Model Providers. When the provider error is a
   *  configuration problem (missing/disabled key), the bubble shows an
   *  "Open settings" button that calls this so the user can fix it in one hop. */
  onOpenProviderSettings?: (page?: 'local') => void;
  /** When the turn parked, on this client's clock. Drives the count-up. */
  stalledSince?: number | null;
  /** Stalled card only: end the turn, keeping everything written so far.
   *  Identical to ESC — see ChatView, which wires it to the same handler. */
  onStop?: () => void;
  /** Plan-limit card: opens the model picker for THIS conversation. */
  onSwitchProviders?: () => void;
  /** The full app's cards also link to the account pages (upgrade plan, ChatGPT usage, OpenRouter
   *  credit); the buddy's small window leaves it off. */
  accountLinks?: boolean;
  /** What KIND of failure the native error was (provider-failure.ts). With it the
   *  card says one plain sentence and offers that kind's way forward
   *  (error-card-copy.ts); without it (an older host) it renders as before. */
  errorKind?: string | null;
  /** The session's provider type, for the provider's name and billing page. */
  providerType?: string | null;
  /** The chat's model is no longer the one that failed, so trying again can help. */
  modelChanged?: boolean;
  /** Too-long card: summarise older messages, then try the reply again. */
  onSummarise?: () => void;
  /** A summary is running: Try again, Summarise and Restart engine would be refused, so they are not offered. */
  summarising?: boolean;
  /** Local engine card: restart it, then try the reply again. */
  /** Returns when the engine is up (or was refused): the button shows the wait. */
  onRestartEngine?: () => void | Promise<unknown>;
  /** Which runtime the session runs. Only 'native' changes anything: the
   *  'stuck' line drops its "check Terminal view" pointer, because a native
   *  session has no Terminal view. Anything else keeps the pointer. */
  provider?: SessionProvider;
  /** A chat whose program is gone: its two ways out, on the 'session-died' notice. */
  ended?: { talked: boolean; said?: string; failed?: string; onClose: () => void; onAgain: () => void };
}

// Which failures get which button: read from the session-error event's `errorCode`. The field is optional,
// so a message without a code falls back to the phrase match below.
const OPEN_SETTINGS_CODES = new Set([
  'openrouter-key-rejected', 'openrouter-key-expired',
  'chatgpt-signin-expired', 'chatgpt-signin-required',
]);

// The fallback: provider-CONFIGURATION errors (missing key, disabled provider,
// no endpoint) from main/providers/provider-registry.ts name where to fix them.
// The screen was renamed twice, so every name it has had still matches — an
// older main process must still get its button. Runtime/stream failures
// ("502…", "The model request failed.") name no screen, so they never match.
function isProviderConfigError(message: string | null | undefined): boolean {
  return !!message && /Settings → (Providers|Model Providers)|Assistant settings → (Cloud providers|Local models)/.test(message);
}

const openPage = (url: string) => () => { void window.claude.shell.openExternal(url); };

const COPY: Record<Exclude<Props['state'], 'stalled'>, string> = {
  'stuck': 'Still waiting on your assistant — check Terminal view if this persists.',
  'session-died': 'Session ended unexpectedly.',
  // 'error' is native-runtime only; the provider's detailed message rides the 'session-error' event, so this
  // copy stays generic.
  'error': 'The model provider returned an error, so this reply stopped.',
};

// Deliberately non-committal: a hung upstream and a dead socket are indistinguishable from inside the app, so the
// copy states the observation and pairs it with two actions rather than guessing a cause
// (docs/error-message-standards.md).
function stalledLine(providerType: string | null | undefined): string {
  return `${providerName(providerType)} may have stopped responding`;
}

// A native session has no Terminal view, so the Claude Code pointer above would be wrong. No button: a
// native 'stuck' always moves on by itself within ~15s (harness-session.ts armWatchdog).
const NATIVE_STUCK_COPY = 'Still waiting on your assistant.';

// Destructive states pick up the L3 destructive ring tokens so they read as
// "something went wrong" rather than just a nudge. Other states reuse the
// neutral bubble styling to stay consistent with ThinkingIndicator.
const DESTRUCTIVE: Props['state'][] = ['session-died', 'error', 'stalled'];

/** "45s" / "2m 14s" / "1h 3m". Whole seconds only — a stalled turn is measured
 *  in minutes and a jittering decimal reads as broken. */
function elapsedLabel(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  if (m < 60) return `${m}m ${total % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** A used-up plan window on any route that has its own card here. */
export function isPlanLimitMessage(message: string | null | undefined): boolean {
  return isChatGptLimitMessage(message) || isChatGptAppLimitMessage(message) || isAgyLimitMessage(message);
}

export default function AttentionBanner({ state, anthropicRequestId, errorMessage, errorCode, errorKind, providerType, onRetry, onOpenProviderSettings, stalledSince, onStop, onSwitchProviders, accountLinks, onSummarise, onRestartEngine, summarising, provider, modelChanged, ended }: Props) {
  // Rides the shared seconds clock while parked. `stalledSince` IS serialized
  // to the host (chat-types.ts) so a reconnecting phone can still see the card
  // — see that field's own comment for why the elapsed number is only
  // approximate there.
  const now = useSecondsTick(state === 'stalled' && stalledSince != null);

  // The sorted error card: when main says what kind of failure this was, one plain sentence, the provider's
  // words under Details, and that kind's buttons. Cards with their own (OpenRouter key and credit, ChatGPT
  // sign-in and plan limits) get null and render below. An expired ChatGPT sign-in or refused OpenRouter key
  // gets the fix on the card itself.
  if (state === 'error' && (errorCode === 'chatgpt-signin-expired' || errorCode === 'chatgpt-signin-required')) {
    // A person who never connected ChatGPT is not told a sign-in "expired".
    return <ProviderSignInCard provider="chatgpt" neverSignedIn={errorCode === 'chatgpt-signin-required'} />;
  }
  // Antigravity answered "Authentication required": the card signs in with Google right here.
  if (state === 'error' && errorCode === AGY_SIGN_IN_REQUIRED) return <ProviderSignInCard provider="antigravity" />;
  if (state === 'error' && (errorCode === 'openrouter-key-rejected' || errorCode === 'openrouter-key-expired')) {
    // Older connections never recorded how they were made, so both ways back are offered.
    return <ProviderSignInCard provider="openrouter" keyExpired={errorCode === 'openrouter-key-expired'} onPasteKey={() => { requestOpenRouterKeyBox(); onOpenProviderSettings?.(); }} />;
  }
  // The app's own connection check failed twice (main sets this code).
  if (state === 'error' && errorCode === 'no-internet') return <NoInternetNotice onRetry={onRetry} />;

  const sorted = state === 'error' ? errorCardCopy(errorKind, errorCode, errorMessage ?? '', providerType, modelChanged, deviceNoun() === 'phone') : null;
  if (sorted) return <SortedErrorCard copy={sorted} providerType={providerType ?? null} anthropicRequestId={anthropicRequestId}
    rawError={errorMessage ?? ''} handlers={{ onOpenProviderSettings, onSwitchProviders, ...(summarising ? {} : { onRetry, onSummarise, onRestartEngine }) }} />;

  if (state === 'session-died' && ended) return <EndedNotice ended={ended} anthropicRequestId={anthropicRequestId} />;

  const destructive = DESTRUCTIVE.includes(state);
  // attention-bubble: a hook for the buddy's small window, which wraps the buttons under the sentence (buddy.css).
  const bubbleBase = 'attention-bubble flex flex-wrap items-center gap-2';
  const bubbleClasses = destructive
    ? `${bubbleBase} ${NOTICE_RING.danger}`
    : bubbleBase;
  const textClasses = destructive
    ? 'text-sm text-fg-2'
    : 'text-sm text-fg-muted italic';
  // Show the spinner while Claude might still be working ('stuck') AND while a
  // turn is parked — a parked turn's stream is still open and the model may yet
  // answer, which is exactly what the spinner means. session-died and error are
  // endings, so they stay still.
  const showSpinner = state === 'stuck' || state === 'stalled';
  // Surface the request ID on terminal failures only (session-died / error):
  // it's strictly a support-correlation aid, so we hide it during the benign
  // 'stuck' banner where Claude is likely still working. Matches the Props
  // doc comment above.
  const showRequestId = (state === 'session-died' || state === 'error') && !!anthropicRequestId;
  // Parked turns append a live count-up to the copy — see the `stalledSince`
  // field comment above for the serialization/skew note.
  const line = state === 'error' && errorMessage
    ? errorMessage
    : state === 'stalled'
      ? stalledLine(providerType) + (stalledSince != null ? ` — no response for ${elapsedLabel(now - stalledSince)}` : '')
      : state === 'stuck' && provider === 'native'
        ? NATIVE_STUCK_COPY
        : COPY[state];
  // Stalled gets its own Retry/Stop pair rather than reusing showRetry, so wiring up error's onRetry can't pick
  // up stalled's styling (or vice versa) through a shared flag.
  const showRetry = state === 'error' && !!onRetry;
  const showStalledRetry = state === 'stalled' && !!onRetry;
  const showStop = state === 'stalled' && !!onStop;
  // A fixable key/sign-in problem gets a direct jump to Cloud providers. With a
  // code, the code decides — an OpenRouter moderation refusal names no screen
  // and must NOT offer Settings (the key is fine). Without one, the phrase does.
  const showOpenSettings =
    state === 'error' && !!onOpenProviderSettings
    && (errorCode ? OPEN_SETTINGS_CODES.has(errorCode) : isProviderConfigError(errorMessage));
  // Not enough OpenRouter credit for THIS request: the fix is on OpenRouter's
  // site, not in Settings — so this card's one action is Add credit.
  const showAddCredit = state === 'error' && errorCode === 'openrouter-credit-short' && !!accountLinks;
  // A used-up ChatGPT plan window is not retryable (the message names when it resets): no Try again, offer
  // another connected provider instead.
  const codexLimit = state === 'error' && isChatGptLimitMessage(errorMessage);
  // The official route's limit names no reset time (OpenAI does not say), so
  // its way out is ChatGPT's own usage page rather than an upgrade link — the
  // cap may be YouCoded's share, which the user can raise there.
  const appLimit = state === 'error' && isChatGptAppLimitMessage(errorMessage);
  // Antigravity's used-up plan: same card, minus the plan links (we know of no upgrade page to send anyone to).
  const planLimit = state === 'error' && isPlanLimitMessage(errorMessage);
  const showSwitch = planLimit && !!onSwitchProviders;
  const showUpgrade = codexLimit && !!accountLinks;
  const showManageUsage = appLimit && !!accountLinks;

  return (
    // The request id stacks under the bubble, inside the same row.
    <ChatNoticeShell className={bubbleClasses} footer={showRequestId && (
      <div className="text-3xs text-fg-muted font-mono mt-1 select-text">
        Request ID: {anthropicRequestId}
      </div>
    )}>
      {showSpinner && <BrailleSpinner size="base" />}
      {/* beside the spinner the sentence shrinks; without this it drops under it on a narrow screen */}
      <span className={showSpinner ? `${textClasses} flex-1 min-w-40` : textClasses}>{line}</span>
      {showRetry && !planLimit && (
        <button
          type="button"
          onClick={onRetry}
          className="text-xs underline text-fg-dim hover:text-fg"
        >
          Try again
        </button>
      )}
      {showStalledRetry && (
        <Button
          size="sm"
          onClick={onRetry}
          className="ml-auto shrink-0"
        >
          Try again
        </Button>
      )}
      {showStop && (
        // Stop is ESC in visible form. Secondary, because "wait for it" and
        // "retry" are the hopeful answers and this is the one that gives up —
        // but it is a real button, because against a dead provider Retry as
        // the only option costs a full conversation re-send per press.
        <Button size="sm" variant="secondary" onClick={onStop} className={showStalledRetry ? 'shrink-0' : 'ml-auto shrink-0'}>
          Stop
        </Button>
      )}
      {showUpgrade && (
        // OpenAI's own upgrade page (the URL the Codex CLI's limit error names). Secondary style, left of Switch providers.
        <Button size="sm" variant="secondary" onClick={openPage(CHATGPT_UPGRADE_URL)} className="ml-auto shrink-0">
          Upgrade plan
        </Button>
      )}
      {showManageUsage && (
        // Same place and style as Upgrade plan on the other route's card.
        <Button size="sm" variant="secondary" onClick={openPage(CHATGPT_MANAGE_USAGE_LINK)} className="ml-auto shrink-0">
          Manage usage
        </Button>
      )}
      {showSwitch && (
        // Opens the model picker so the choice is the user's. Stays the primary action, right of Upgrade plan.
        <Button size="sm" onClick={onSwitchProviders} className={showUpgrade || showManageUsage ? 'shrink-0' : 'ml-auto shrink-0'}>
          Switch providers
        </Button>
      )}
      {showAddCredit && (
        <Button size="sm" onClick={openPage(OPENROUTER_CREDITS_URL)} className="ml-auto shrink-0">
          Add credit
        </Button>
      )}
      {showOpenSettings && (
        // ml-auto pushes the CTA to the right edge of the bubble, past the
        // message text. Plain-words label (no glyph) per standing preference.
        <Button
          size="sm"
          onClick={() => onOpenProviderSettings?.()}
          className="ml-auto shrink-0"
        >
          Open settings
        </Button>
      )}
    </ChatNoticeShell>
  );
}

/** A chat whose program is gone: what it printed, and the ways on. */
function EndedNotice({ ended, anthropicRequestId }: { ended: NonNullable<Props['ended']>; anthropicRequestId?: string | null }) {
  const [reporting, setReporting] = React.useState(false);
  return (
    <>
      <ChatNoticeBubble tone="danger" line={ended.failed ?? COPY['session-died']} details={ended.said}
        footer={anthropicRequestId ? <div className="text-3xs text-fg-muted font-mono mt-1 select-text">Request ID: {anthropicRequestId}</div> : undefined}
        buttons={<>
          {!ended.failed && <Button size="sm" variant="secondary" onClick={() => setReporting(true)}>Report bug</Button>}
          <Button size="sm" variant="secondary" onClick={ended.onClose}>Close</Button>
          <Button size="sm" onClick={ended.onAgain}>{ended.talked && !ended.failed ? 'Resume' : 'Try again'}</Button>
        </>} />
      <EndedReport open={reporting} onClose={() => setReporting(false)} talked={ended.talked} said={ended.said} />
    </>
  );
}

const ACTION_LABEL: Record<ErrorCardAction, string> = {
  'open-settings': 'Open settings', 'add-credit': 'Add credit', 'billing': 'Open billing',
  'switch-model': 'Switch model', 'summarise': 'Summarise and continue', 'report-bug': 'Report bug', 'restart-engine': 'Restart engine', 'try-again': 'Try again',
};

/** The red card for a native error with a known kind. Same bubble and ring as the
 *  card above (it replaces the reply in the same spot); buttons sit at the right,
 *  the last one filled — the card's main action (guide: Status and notices). */
function SortedErrorCard({ copy, providerType, anthropicRequestId, rawError, handlers }: {
  copy: ReturnType<typeof errorCardCopy> & object; providerType: string | null; anthropicRequestId?: string | null; rawError: string;
  handlers: { onRetry?: () => void; onOpenProviderSettings?: (page?: 'local') => void; onSwitchProviders?: () => void; onSummarise?: () => void; onRestartEngine?: () => void | Promise<unknown> };
}) {
  const billing = billingUrl(providerType);
  // The card opens its own bug report, carrying the provider's exact words (as
  // EngineCard does), so App wires nothing.
  const [reporting, setReporting] = React.useState(false);
  // A booting engine takes up to half a minute and ignores further presses, so say it is under way.
  const [restarting, setRestarting] = React.useState(false);
  const restart = handlers.onRestartEngine;
  const press: Partial<Record<ErrorCardAction, (() => void) | undefined>> = {
    'try-again': handlers.onRetry, 'switch-model': handlers.onSwitchProviders,
    // The tab the card's own sentence names; every other card means Cloud providers.
    'open-settings': handlers.onOpenProviderSettings && (() => handlers.onOpenProviderSettings?.(copy.line.includes('Assistant settings → Local models') ? 'local' : undefined)),
    'summarise': handlers.onSummarise, 'report-bug': () => setReporting(true), 
    'restart-engine': restart ? () => { setRestarting(true); void Promise.resolve(restart()).finally(() => setRestarting(false)); } : undefined,
    'billing': billing ? openPage(billing) : undefined,
  };
  // An action whose handler this screen lacks (a phone without the picker, say) is left out, never a dead button.
  const actions = copy.actions.filter((a) => press[a]);
  const buttons = actions.length > 0 ? (
    <>
      {actions.map((a, i) => (
        <Button key={a} size="sm" variant={i === actions.length - 1 ? 'primary' : 'secondary'} onClick={press[a]}
          disabled={restarting && (a === 'restart-engine' || a === 'try-again')}>
          {restarting && a === 'restart-engine' ? 'Restarting…' : ACTION_LABEL[a]}
        </Button>
      ))}
    </>
  ) : undefined;
  // ChatNoticeBubble also draws the expired-sign-in and no-internet cards, so the three cannot drift apart.
  return (
    <>
      <ChatNoticeBubble tone="danger" line={copy.line} details={copy.details} buttons={buttons}
        footer={anthropicRequestId ? <div className="text-3xs text-fg-muted font-mono mt-1 select-text">Request ID: {anthropicRequestId}</div> : undefined} />
      <BugReportPopup open={reporting} onClose={() => setReporting(false)} context={{ surface: 'Chat', error: rawError }} />
    </>
  );
}
