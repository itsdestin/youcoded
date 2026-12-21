import { useCallback, useEffect, useRef, useState } from 'react';
import type { FirstRunState, PrerequisiteState } from '../../shared/first-run-types';
import BrailleSpinner from './BrailleSpinner';
import { describeStep, isStopped, stoppedSentence } from './first-run/describe-step';
import { rememberSetupChoice, setupEndedOn } from './first-run/remember-setup-choice';
import { Button, CARD_LEVEL_1, ErrorState, FieldError, FoldRow } from './ui';
import { BrandWordmark } from './brand/BrandLockup';
import { SignInChoices, type WayIn } from './first-run/SignInChoices';
import { StatusStrip } from './ui/StatusStrip';
import { ApiKeySetup } from './first-run/ApiKeySetup';
import { LocalModelSetup } from './first-run/LocalModelSetup';
import type { KeyService } from './first-run/recognise-key';
import { useScreenOpen, ScreenMark } from '../shoot-mode';
import { deviceNoun, getCapabilities } from '../platform';
import { gateAgyNotice } from '../state/agy-notice';
import { AGY_INSTALL_FAILED, AGY_INSTALL_PAGE, useAgyInstall } from '../hooks/useAgyInstall';
import { AgyNoticeDialog } from './AgyNoticeDialog';
import type { AgyAccountStatus } from '../../shared/agy-account-types';
import { useEasedProgress } from '../hooks/use-eased-progress';

// The ChatGPT kill switch (design §6): main sets `chatgpt.supported` false
// under YOUCODED_CHATGPT=0, and the button must vanish with it — a button whose
// backend is switched off would be a dead button on the first screen. Read as
// `=== true` so a missing namespace reads as "not supported". WHY openExternal:
// remote clients can view the host account now, but only the backend's own
// screen (desktop or Android local) can finish the browser callback.
function isChatGptSupported(): boolean {
  return (window as any).claude?.chatgpt?.supported === true && getCapabilities().openExternal;
}

/**
 * This computer's Antigravity, for the sign-in choices: null where the app cannot run it (the settings card hides on the same test).
 * Asked when the choices are on screen, so agy is never started before the window; and again when the window comes back while it is
 * missing (it may have been installed in a terminal meanwhile; the settings card does the same).
 */
function useAntigravityOffer(): { state: AgyAccountStatus['state'] | null; installHere: boolean; look: () => void } {
  const api = (window as any).claude?.antigravity as { status(o?: { refresh?: boolean }): Promise<AgyAccountStatus> } | undefined;
  const shown = !!api && deviceNoun() !== 'phone' && getCapabilities().openExternal;
  const [state, setState] = useState<AgyAccountStatus['state']>('unknown');
  const [installHere, setInstallHere] = useState(false);
  const look = useCallback(() => {
    void api?.status({ refresh: true }).then((s) => { setState(s.state); setInstallHere(s.installHere === true); }, () => setState('unknown'));
  }, [api]);
  useEffect(() => { if (shown) look(); }, [shown, look]);
  useEffect(() => {
    if (state !== 'not-installed') return;
    window.addEventListener('focus', look);
    return () => window.removeEventListener('focus', look);
  }, [state, look]);
  return { state: shown ? state : null, installHere, look };
}

/* ------------------------------------------------------------------ */
/*  ProgressBar                                                       */
/* ------------------------------------------------------------------ */

function ProgressBar({ percent, eased = false }: { percent: number; eased?: boolean }) {
  const clamped = Math.min(100, Math.max(0, percent));
  // WHY no percentage (first-run deck L-1, "one line and a bar"): the step line says
  // where setup is; a number beside it only invited reading 23% as "stuck".
  return (
    <div className="brand-track w-full" role="progressbar" aria-valuenow={Math.round(clamped)} aria-valuemin={0} aria-valuemax={100}>
      {/* WHY a 4% floor: setup reports 0 while its first download starts, and an empty
          track read as "nothing is happening". */}
      <div className={`brand-bar-fill ${eased ? '' : 'transition-all duration-500'}`} style={{ width: `${Math.max(4, clamped)}%` }} />
    </div>
  );
}

/** The first start's progress card: a bar that moves steadily between the box's reports (use-eased-progress.ts). Its own
 *  component because the bar's easing is a hook, and the card is only drawn while Claude Code installs. */
function ClaudeInstallCard({ install }: { install: NonNullable<FirstRunState['claudeInstall']> }) {
  const { stage, ratio, mb, toolsDone, toolsTotal } = install;
  const toolsRatio = toolsTotal ? Math.min(1, (toolsDone ?? 0) / toolsTotal) : 0;
  const reported = stage === 'download' ? 30 + 70 * Math.min(1, Math.max(0, ratio ?? 0)) : stage === 'tools' ? 3 + 27 * toolsRatio : 3;
  // How far the bar may creep while the box has nothing new to say: a tool's worth (at least 1.5%) in the tools step, a
  // little in the download (it is measured, so the report is close), and never past the end of the stage.
  const stageEnd = stage === 'download' ? 100 : stage === 'tools' ? 30 : 8;
  const creepRoom = stage === 'tools' ? Math.max(1.5, 27 / Math.max(1, toolsTotal ?? 1)) : stage === 'download' ? 1 : 3;
  const pct = useEasedProgress(reported, Math.min(stageEnd - 0.3, reported + creepRoom));
  const title = stage === 'download' ? 'Downloading Claude Code…' : stage === 'tools' ? 'Installing tools…' : 'Getting ready…';
  const detail = stage === 'download' && mb ? `${Math.round(mb * Math.min(1, ratio ?? 0))} of ${mb} MB · `
    : stage === 'tools' && toolsTotal ? `${toolsDone ?? 0} of ${toolsTotal} · ` : '';
  return (
    <div className="brand-card w-full p-6 flex flex-col gap-3" role="status">
      <p className="text-sm text-fg flex items-center gap-2"><BrailleSpinner size="sm" />{title}</p>
      <ProgressBar percent={pct} eased />
      <p className="text-xs text-fg-muted">{detail}You will be asked to sign in shortly.</p>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  AuthScreen                                                        */
/* ------------------------------------------------------------------ */

function AuthScreen({
  authMode,
  claudeInstalling,
  claudeInstall,
  onOAuth,
  onChatGpt,
  onOpenRouter,
  onAntigravity,
  onApiKey,
  onCancel,
  offline,
}: {
  authMode: FirstRunState['authMode'];
  /** Card #236: the last sign-in found no internet (the app's own check) — the login buttons give way to the notice. */
  offline?: boolean;
  onOAuth: () => void;
  // Sign in with ChatGPT (design 2026-09-04, Q-1a): a second plan the app can
  // run on from day one, so a ChatGPT-only user is not sent to "Skip setup".
  onChatGpt: () => void;
  // OpenRouter's own sign-in (PKCE against openrouter.ai/auth — spec
  // 2026-08-31-openrouter-connection-trust-design.md §3.5). Review
  // 2026-09-05 P-5: it belongs on this screen beside the other two plans.
  onOpenRouter: () => void;
  // Antigravity's own Google sign-in (or go straight on when it is signed in already).
  onAntigravity: () => void;
  // F-1/F-2: any key the app supports, run on YouCoded's own assistant.
  onApiKey: (key: string, service: KeyService) => void;
  // S-1: Claude Code installs after "Log in with Claude", not before the screen.
  claudeInstalling: boolean;
  /** iPhone: the box's first-start stage and download share (FirstRunState.claudeInstall); absent elsewhere. */
  claudeInstall?: FirstRunState['claudeInstall'];
  // The wait screen's way back (Destin, 2026-10-03): without it, changing your mind after
  // pressing a sign-in button meant restarting the app.
  onCancel: () => void;
}) {
  const offer = useAntigravityOffer();
  const antigravity = offer.state;
  const agyInstall = useAgyInstall();
  const [localOpen, setLocalOpen] = useState(authMode === 'local');
  // Round 3 review (A-7): the API key opens its own page, like Use a local model.
  const [keyOpen, setKeyOpen] = useState(authMode === 'apikey');
  // The way last pressed, so the offline notice's Try again repeats exactly that sign-in.
  const [lastWay, setLastWay] = useState<WayIn | null>(null);
  // The first start's stages (2026-12-14, "getting ready takes a very long time and isn't transparent"): a short check, the
  // box's tools installing (counted: "14 of 38"), then Claude Code downloading (measured). The bar is one run: the tools
  // fill its first 30%, the download the rest. Nothing here ticks on a timer, so a frozen box looks frozen, not busy.
  // The waiting line keeps the card around it (P-6): the screen does not
  // change shape between pressing a button and coming back from the browser.
  // Brand rebuild (2026-10-04): the app's first-level card, so setup's boxes are the same
  // boxes the app opens onto.
  const card = 'brand-card w-full p-6 flex flex-col items-center gap-4';

  if (authMode === 'oauth' && claudeInstalling && claudeInstall) {
    // iPhone (Destin, deck claude-install-progress, 2026-12-13): "Setup's bar", plus "keep our braille spinner directly to
    // the left of getting ready/downloading" and "you will be asked to sign in shortly". 2026-12-14: the tools step is
    // counted too, so the longest wait names what it is doing.
    return <ClaudeInstallCard install={claudeInstall} />;
  }
  if (authMode === 'oauth' && claudeInstalling) {
    return (
      <div className={card}>
        <StatusStrip tone="busy" className="w-full" detail="Your browser opens to sign in as soon as it finishes.">
          Installing Claude Code…
        </StatusStrip>
      </div>
    );
  }

  if (agyInstall.installing) {
    return (
      <div className={card}>
        <StatusStrip tone="busy" className="w-full" detail="Your browser opens to sign in as soon as it finishes.">
          Installing Antigravity…
        </StatusStrip>
      </div>
    );
  }

  if (localOpen) {
    return (
      <div className={card}>
        <LocalModelSetup onBack={() => setLocalOpen(false)} />
      </div>
    );
  }

  if (keyOpen) {
    return (
      <div className={card}>
        <ApiKeySetup onBack={() => setKeyOpen(false)} onSubmit={onApiKey} />
      </div>
    );
  }

  if (authMode === 'oauth' || authMode === 'chatgpt' || authMode === 'openrouter' || authMode === 'antigravity') {
    // Wording: Destin, 2026-12-13 ("Opening your browser, please sign in to Claude Code.").
    const where = authMode === 'chatgpt' ? 'ChatGPT' : authMode === 'openrouter' ? 'OpenRouter' : authMode === 'antigravity' ? 'Antigravity' : 'Claude Code';
    return (
      <div className={card}>
        <div className="flex items-center justify-center gap-2 text-sm text-fg-dim">
          <BrailleSpinner size="sm" />
          <span>Opening your browser, please sign in to {where}.</span>
        </div>
        <Button variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    );
  }

  const pick = (w: WayIn) => {
    setLastWay(w);
    if (w === 'claude') onOAuth();
    else if (w === 'chatgpt') onChatGpt();
    else if (w === 'openrouter') onOpenRouter();
    else if (w === 'antigravity') {
      // WHY before the sign-in: what Antigravity does with a chat belongs before handing it a Google account. Cancel leaves these choices as they
      // are. The answer rides on the first chat's start (agy-notice.ts), so it is not asked again there.
      // Missing: YouCoded installs it first (useAgyInstall asks the same notice before, as installing accepts Google's terms), then
      // the sign-in follows; where Google has no installer YouCoded runs, Google's install page opens and the choices look again when the window comes back.
      if (antigravity === 'not-installed' && !offer.installHere) void window.claude.shell.openExternal(AGY_INSTALL_PAGE);
      else if (antigravity === 'not-installed') void agyInstall.install().then((ok) => { if (ok) { offer.look(); gateAgyNotice(onAntigravity); } });
      else gateAgyNotice(onAntigravity);
    }
    else if (w === 'local') setLocalOpen(true);
    else setKeyOpen(true);
  };
  return (
    <div className="w-full flex flex-col gap-3">
      <SignInChoices chatGpt={isChatGptSupported()} antigravity={antigravity} antigravityInstallHere={offer.installHere} onPick={pick} offline={offline} lastWay={lastWay} />
      {agyInstall.error !== null && <FieldError as="p" size="2xs" className="text-center">{`${AGY_INSTALL_FAILED} ${agyInstall.error}`.trim()}</FieldError>}
      {/* WHY the backup warning is gone from here (deck first-run-4 P4-2, Destin: "remove
          the copy at the bottom about backups. this is a weird place for that warning").
          The line about changing it later takes its place. */}
      <p className="text-sm text-fg-muted text-center">You can change this at any time.</p>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  SetupStopped                                                      */
/* ------------------------------------------------------------------ */

/**
 * A failed step (deck first-run-1 R-2, "we can make this feel more polished"): one card
 * with the stop sign, a plain sentence, Retry, and the raw message folded under
 * "Show details" (E-2). The raw text is never the headline — it names URLs and tools a
 * new user can't act on — but it stays one click away for support.
 */
function SetupStopped({ sentence, detail, busy, onRetry }: { sentence: string; detail: string; busy: boolean; onRetry: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="brand-card w-full p-6 flex flex-col gap-5" role="alert">
      {/* P2-2 (Destin, deck first-run-2): "square exclamation/error icon, directly to the
          left of the setup stopped / git couldn't be installed message". */}
      {/* P3-3: the mark and its two lines centred as one group in the card. */}
      <div className="flex items-center justify-center gap-4">
        <span className="brand-stop" aria-hidden>
          <svg viewBox="0 0 24 24" width={22} height={22} fill="none" stroke="currentColor" strokeWidth={2.6} strokeLinecap="round"><path d="M12 6v7.5M12 18h.01" /></svg>
        </span>
        <div className="min-w-0">
          <h2 className="brand-heading text-xl text-fg">Setup stopped</h2>
          <p className="text-sm text-fg-dim">{sentence}</p>
        </div>
      </div>
      <Button variant="primary" size="lg" className="brand-primary w-full" onClick={onRetry} disabled={busy}>
        {busy ? 'Trying again…' : 'Try again'}
      </Button>
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="self-center text-sm text-fg-muted hover:text-fg transition-colors">
        {open ? 'Hide details' : 'Show details'}
      </button>
      {open && <p className="w-full text-left text-xs text-fg-dim leading-relaxed select-text break-words bg-well rounded-lg p-3">{detail}</p>}
    </section>
  );
}

/* ------------------------------------------------------------------ */
/*  CompletionCard                                                    */
/* ------------------------------------------------------------------ */

function CompletionCard() {
  return (
    <div className="flex flex-col items-center gap-2 text-center">
      <h2 className="brand-heading text-2xl text-fg">You're all set</h2>
      {/* First-run guide design 2026-09-10 §1.2: the three "try this first"
          bullets are gone — the buddy's tour covers them once the app opens,
          so listing them here would say everything twice. */}
      <p className="text-sm text-fg-dim">Your assistant will show you around once the app opens.</p>
      <div className="flex items-center justify-center gap-2 text-xs text-fg-muted pt-1">
        <BrailleSpinner size="sm" />
        <span>Opening YouCoded…</span>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  FirstRunView (default export)                                     */
/* ------------------------------------------------------------------ */

interface FirstRunViewProps {
  onComplete: () => void;
}

export default function FirstRunView({ onComplete }: FirstRunViewProps) {
  // Photo-only build: the step comes from the `?firstRun=` switch, so opening is a no-op.
  useScreenOpen('first-run', () => {});
  const [state, setState] = useState<FirstRunState | null>(null);

  // First launch has no user theme. The screen itself paints the brand palette
  // (.brand-surface); the page underneath is held on Light so nothing outside it
  // (scrollbars, the window's own colour scheme) shows a different theme. ThemeProvider
  // overrides this once the main app mounts after completion.
  useEffect(() => {
    const root = document.documentElement;
    const prev = root.getAttribute('data-theme');
    root.setAttribute('data-theme', 'light');
    return () => {
      if (prev) root.setAttribute('data-theme', prev);
      else root.removeAttribute('data-theme');
    };
  }, []);

  // Fetch initial state + subscribe to updates
  useEffect(() => {
    const api = (window as any).claude.firstRun;

    api.getState().then((s: FirstRunState) => setState(s));

    const handler = api.onStateChanged((s: FirstRunState) => setState(s));

    return () => {
      (window as any).claude.off('first-run:state', handler);
    };
  }, []);

  // Transition to main app on completion.
  // When the step reaches LAUNCH_WIZARD or COMPLETE, wait 1.5s then transition.
  // If the step changes away (e.g. re-detection on resume), the timer is cleaned
  // up and re-created when the step reaches a terminal state again.
  useEffect(() => {
    if (!state) return;
    if (state.currentStep === 'LAUNCH_WIZARD' || state.currentStep === 'COMPLETE') {
      const timer = setTimeout(onComplete, 1500);
      return () => clearTimeout(timer);
    }
  }, [state?.currentStep]); // eslint-disable-line react-hooks/exhaustive-deps

  // The first chat opens on whatever setup ended on (design §5, review R2-12): an install set up without a Claude login whose forms
  // opened on "Claude Code" would fail at its very first session, and one set up on Claude must not open on an older choice.
  // Runs once per mount and never delays the hand-off below.
  const remembered = useRef(false);
  useEffect(() => {
    const ended = state && !remembered.current ? setupEndedOn(state) : null;
    if (!ended) return;
    remembered.current = true;
    rememberSetupChoice(ended);
  }, [state?.currentStep, state?.authMode, state?.setupProvider]);

  // Busy while any prerequisite is actively installing or being checked. The
  // retry path is guarded against re-entry in the main process too, but
  // disabling the button here is the first line of defense against the
  // concurrent-install race (two installers colliding on the same download).
  const busy = !!state?.prerequisites.some(
    (p) => p.status === 'installing' || p.status === 'checking',
  );

  const handleRetry = useCallback(() => {
    if (busy) return;
    (window as any).claude.firstRun.retry();
  }, [busy]);

  const handleOAuth = useCallback(() => {
    (window as any).claude.firstRun.startAuth('oauth');
  }, []);

  // The ChatGPT round-trip: main opens chatgpt.com and waits for OpenAI's
  // callback (docs/archive/investigations/2026-09-04-chatgpt-subscription-paths.md §2).
  const handleChatGpt = useCallback(() => {
    (window as any).claude.firstRun.startAuth('chatgpt');
  }, []);

  const handleCancelAuth = useCallback(() => {
    (window as any).claude.firstRun.cancelAuth?.();
  }, []);

  const handleOpenRouter = useCallback(() => {
    (window as any).claude.firstRun.startAuth('openrouter');
  }, []);

  const handleAntigravity = useCallback(() => {
    (window as any).claude.firstRun.startAuth('antigravity');
  }, []);

  // F-2: the service travels with the key, because a key now runs on YouCoded's
  // own assistant rather than being handed to Claude Code.
  const handleApiKey = useCallback((key: string, service: KeyService) => {
    (window as any).claude.firstRun.submitApiKey(key, service);
  }, []);

  const launching =
    state?.currentStep === 'LAUNCH_WIZARD' || state?.currentStep === 'COMPLETE';

  const stopped = !!state && isStopped(state);
  const { heading, line } = state ? describeStep(state) : { heading: '', line: null };
  const installing = state?.currentStep === 'DETECT_PREREQUISITES' || state?.currentStep === 'INSTALL_PREREQUISITES';

  return (
    // WHY brand-surface (first-run deck B-2, "brand lavender, always"): setup has no
    // theme yet, so it wears the brand's own palette; the app's primitives inside it
    // read the brand colours through the same tokens they use everywhere else.
    <div className="brand-surface absolute inset-0">
    {/* WHY an inner scroller (2026-10-15, the one scroll fade): the fade is a mask, and on the
        brand surface itself it would fade the lavender background away at the edges too. The
        surface stays put; only the setup content fades as it scrolls. */}
    <div className="scroll-mask absolute inset-0 overflow-y-auto">
      {state && <ScreenMark name="first-run" />}
      {/* WHY a fixed top and not centred (deck first-run-3 P3-2, Destin: "the brand stuff
          can be bigger and sit at a fixed upwards of center position, then the
          loading/action menus a bit further below it"): centring moved the logo every time
          a step's content changed height. It now holds one place above the middle on every
          step, and each step's content starts a fixed distance below it. */}
      <div className="brand-stage">
        {/* The name with the tagline stacked under it, no icon (deck first-run-5 P5-3 "bigger",
            first-run-6 P6-2: "drop the icon. i thought i picked the stacked option"). */}
        {/* The size follows the window (deck first-run-7: "make sure these windows all resize
            properly and fit the pages"): 88px on a normal window, down to 44px on a short or
            narrow one, so each step's content stays in view. */}
        <BrandWordmark size="clamp(44px, min(9.5vh, 17vw), 88px)" tagline="stack" />

        {launching ? (
          <CompletionCard />
        ) : (
          <div className="flex flex-col items-center gap-4 w-full max-w-md">
            {state && (
              <div className="text-center">
                {/* P4-1/P5-1: the app's own spinner, exactly as everywhere else (Destin: "the
                    spinner should be the same one we use everywhere else"), beside the heading. */}
                {heading && (
                  <h1 className="brand-heading text-3xl max-sm:text-2xl text-fg inline-flex items-center gap-3">
                    {installing && !stopped && <BrailleSpinner size="3xl" />}
                    {heading}
                  </h1>
                )}
                {line && <p className="mt-1 text-sm text-fg-dim">{line}</p>}
              </div>
            )}

            {/* L-2: while setup is stopped the bar goes away, so nothing on screen
                still looks busy. (P6-1: the grey line stays above the bar, under the heading.) */}
            {state && installing && !stopped && <ProgressBar percent={state.overallProgress} />}

            {state?.currentStep === 'AUTHENTICATE' && (
              <AuthScreen
                authMode={state.authMode}
                onOAuth={handleOAuth}
                onChatGpt={handleChatGpt}
                onOpenRouter={handleOpenRouter}
                onAntigravity={handleAntigravity}
                onApiKey={handleApiKey}
                onCancel={handleCancelAuth}
                offline={!!state.lastErrorOffline}
                claudeInstalling={state.prerequisites.some((p) => p.name === 'claude' && p.status === 'installing')}
                claudeInstall={state.claudeInstall}
              />
            )}

            {/* E-2: a failure is the app's standard error card — one plain sentence and
                Retry — with the raw text behind "Show details". Retry appears only when
                re-running the install pass is the right answer (canRetry: a refused key
                or a sign-in message must not offer to reinstall the app's plumbing). */}
            {stopped && state?.lastError && <SetupStopped
              sentence={stoppedSentence(state)}
              detail={state.lastError}
              busy={busy}
              onRetry={handleRetry}
            />}
            {/* Card #236: an offline sign-in says so in place of the login buttons (SignInChoices), not down here. */}
            {state?.lastError && !stopped && !state.lastErrorOffline && (
              <FieldError as="p" size="2xs" className="text-center max-w-md">
                {state.lastError}
              </FieldError>
            )}
          </div>
        )}
      </div>

      {/* WHY its own copy: App shows this screen instead of itself, so App's is not there to ask. WHY brand-tokens: it is drawn outside
          this page, and in the saved theme's colours it came up dark over this always-light page. */}
      <AgyNoticeDialog className="brand-tokens" />

      {/* The "Skip setup (I installed via terminal)" link is gone — review
          2026-09-05 P-6. Three sign-ins and a key/local route cover every way
          in; the skip left people on a screen with nothing signed in. */}
    </div>
    </div>
  );
}
