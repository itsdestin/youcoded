import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { guideOffHere } from './guide/guide-state';
import type { FirstRunState } from '../../shared/first-run-types';
import BrailleSpinner from './BrailleSpinner';
import { describeStep, isStopped, stoppedSentence } from './first-run/describe-step';
import { rememberSetupChoice, setupEndedOn } from './first-run/remember-setup-choice';
import { Button, ErrorState, FieldError } from './ui';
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
import { earlySetup, setEarlySetup, useEarlySetup } from './first-run/early-setup';
import { retryPhoneBackend, showStartFailure } from '../android-local-bridge';
import { startsOnSetup, usePhoneBackend } from '../phone-backend';
import { inPhoneApp } from '../device';
import { useEasedProgress } from '../hooks/use-eased-progress';
import { useMeshOn } from './mesh/mesh-gate';
import { WindowStrip } from './WindowStrip';

// Hidden when main reports ChatGPT unsupported (YOUCODED_CHATGPT=0; missing = unsupported).
// openExternal: only the host's own screen can finish the browser callback.
function isChatGptSupported(): boolean {
  return window.claude?.chatgpt?.supported === true && getCapabilities().openExternal;
}

/** This computer's Antigravity for the sign-in choices; null where the app cannot run it. Asked
 *  only once the choices show (agy never starts before the window), and again on window focus
 *  while missing. */
function useAntigravityOffer(): { state: AgyAccountStatus['state'] | null; installHere: boolean; look: () => void } {
  const api = window.claude?.antigravity as { status(o?: { refresh?: boolean }): Promise<AgyAccountStatus> } | undefined;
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


function ProgressBar({ percent, eased = false }: { percent: number; eased?: boolean }) {
  const clamped = Math.min(100, Math.max(0, percent));
  return (
    <div className="brand-track w-full" role="progressbar" aria-valuenow={Math.round(clamped)} aria-valuemin={0} aria-valuemax={100}>
      {/* 4% floor: setup reports 0 while the first download starts. */}
      <div className={`brand-bar-fill ${eased ? '' : 'transition-all duration-500'}`} style={{ width: `${Math.max(4, clamped)}%` }} />
    </div>
  );
}

/** Its own component because the bar's easing is a hook. */
function ClaudeInstallCard({ install, onCancel }: { install: NonNullable<FirstRunState['claudeInstall']>; onCancel: () => void }) {
  const { stage, ratio, mb, toolsDone, toolsTotal } = install;
  const toolsRatio = toolsTotal ? Math.min(1, (toolsDone ?? 0) / toolsTotal) : 0;
  const reported = stage === 'download' ? 30 + 70 * Math.min(1, Math.max(0, ratio ?? 0)) : stage === 'tools' ? 3 + 27 * toolsRatio : 3;
  // How far the bar may creep while nothing new is reported; never past the stage's end.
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
      {/* A stalled download must not hold the person here: the other ways in are behind this. */}
      <Button variant="ghost" className="self-center" onClick={onCancel}>Cancel</Button>
    </div>
  );
}


/** "Log in" pressed while the phone's assistant is still starting. */
function GettingReadyCard({ browser, onCancel }: { /** The way pressed opens the browser. */ browser: boolean; onCancel: () => void }) {
  const backend = usePhoneBackend();
  const reported = backend.state === 'ready' ? 80 : backend.state === 'starting' && backend.percent !== null ? 5 + backend.percent * 0.55 : 60;
  const pct = useEasedProgress(reported, Math.min(98, reported + 18));
  return (
    <div className="brand-card w-full p-6 flex flex-col gap-3" role="status">
      <p className="text-sm text-fg flex items-center gap-2"><BrailleSpinner size="sm" />{browser ? 'Getting ready to sign in…' : 'Getting ready…'}</p>
      <ProgressBar percent={pct} eased />
      <p className="text-xs text-fg-muted">{browser ? 'Your browser opens to sign in as soon as it finishes.' : 'You can enter your key as soon as it finishes.'}</p>
      <Button variant="ghost" className="self-center" onClick={onCancel}>Cancel</Button>
    </div>
  );
}

/** The pairing popup, loaded only when pressed: setup carries none of it otherwise. */
const SetupJoinDialog = lazy(() => import('./mesh/DevicesFlow').then((m) => ({ default: m.SetupJoinDialog })));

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
  failed,
  onJoin,
}: {
  onJoin?: () => void;
  /** The last sign-in ended in a problem, which shows above the choices. */
  failed: boolean;
  authMode: FirstRunState['authMode'];
  /** The last sign-in found no internet: the login buttons give way to the notice. */
  offline?: boolean;
  onOAuth: () => void;
  onChatGpt: () => void;
  onOpenRouter: () => void;
  onAntigravity: () => void;
  onApiKey: (key: string, service: KeyService) => void | Promise<void>;
  // Claude Code installs after "Log in with Claude", not before this screen.
  claudeInstalling: boolean;
  /** iPhone only: first-start stage and download share. */
  claudeInstall?: FirstRunState['claudeInstall'];
  // The wait screen's way back after pressing a sign-in button.
  onCancel: () => void;
}) {
  const offer = useAntigravityOffer();
  const antigravity = offer.state;
  const agyInstall = useAgyInstall();
  const [localOpen, setLocalOpen] = useState(authMode === 'local');
  const [keyOpen, setKeyOpen] = useState(authMode === 'apikey');
  // The way last pressed, so the offline notice's Try again repeats that sign-in.
  const [lastWay, setLastWay] = useState<WayIn | null>(null);
  // Cancel on the Antigravity download only leaves the wait: it keeps downloading, and a later finish must
  // not open Google's sign-in on someone who has moved on.
  const [agyWaitLeft, setAgyWaitLeft] = useState(false);
  const agyCancelled = useRef(false);
  const leaveAgyWait = (left: boolean) => { agyCancelled.current = left; setAgyWaitLeft(left); };
  // The tool install fills the first 30% of the bar, the download the rest; nothing ticks on a
  // timer, so a frozen install looks frozen. The waiting line keeps the card around it.
  const card = 'brand-card w-full p-6 flex flex-col items-center gap-4';
  const pick = (w: WayIn) => {
    setLastWay(w);
    if (earlySetup().waiting) { setEarlySetup({ pressed: w }); return; }
    if (w === 'antigravity') leaveAgyWait(false);
    if (w === 'claude') onOAuth();
    else if (w === 'chatgpt') onChatGpt();
    else if (w === 'openrouter') onOpenRouter();
    else if (w === 'antigravity') {
      // The Antigravity notice comes before handing Google an account (useAgyInstall asks it before
      // installing). Where YouCoded cannot install it, Google's page opens.
      if (antigravity === 'not-installed' && !offer.installHere) void window.claude.shell.openExternal(AGY_INSTALL_PAGE);
      // Still downloading after a Cancel: back to that wait, not a second install.
      else if (agyInstall.installing) return;
      else if (antigravity === 'not-installed') void agyInstall.install().then((ok) => { if (ok) { offer.look(); if (!agyCancelled.current) gateAgyNotice(onAntigravity); } });
      else gateAgyNotice(onAntigravity);
    }
    // Neither opens a sign-in, so an earlier one's failure notice is cleared here.
    else if (w === 'local') { onCancel(); setLocalOpen(true); }
    else { onCancel(); setKeyOpen(true); }
  };
  // Pressed before sign-in could start: it runs by itself as soon as it can. The card stays up until that sign-in shows.
  const early = useEarlySetup();
  const [starting, setStarting] = useState(false);
  useEffect(() => {
    if (early.waiting || !early.pressed) return;
    const way = early.pressed;
    setEarlySetup({ pressed: null });
    setStarting(true);
    pick(way);
  }, [early.waiting, early.pressed]); // eslint-disable-line react-hooks/exhaustive-deps
  // A press can also end without a sign-in starting (its notice declined), so the card gives up by itself.
  useEffect(() => {
    if (!starting) return undefined;
    if (authMode !== 'none' || failed) { setStarting(false); return undefined; }
    const t = setTimeout(() => setStarting(false), 4_000);
    return () => clearTimeout(t);
  }, [starting, authMode, failed]);
  if ((early.waiting && early.pressed) || (starting && !localOpen && !keyOpen && authMode === 'none')) {
    return <GettingReadyCard browser={(early.pressed ?? lastWay) !== 'apikey'} onCancel={() => { setStarting(false); setEarlySetup({ pressed: null }); if (!early.waiting) onCancel(); }} />;
  }

  if (authMode === 'oauth' && claudeInstalling && claudeInstall) {
    return <ClaudeInstallCard install={claudeInstall} onCancel={onCancel} />;
  }
  if (authMode === 'oauth' && claudeInstalling) {
    return (
      <div className={card}>
        <StatusStrip tone="busy" className="w-full" detail="Your browser opens to sign in as soon as it finishes.">
          Installing Claude Code…
        </StatusStrip>
        <Button variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    );
  }

  if (agyInstall.installing && !agyWaitLeft) {
    return (
      <div className={card}>
        <StatusStrip tone="busy" className="w-full" detail="Your browser opens to sign in as soon as it finishes.">
          Installing Antigravity…
        </StatusStrip>
        <Button variant="ghost" onClick={() => leaveAgyWait(true)}>Cancel</Button>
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
        <ApiKeySetup onBack={() => { setKeyOpen(false); onCancel(); }} onSubmit={onApiKey} />
      </div>
    );
  }

  if (authMode === 'oauth' || authMode === 'chatgpt' || authMode === 'openrouter' || authMode === 'antigravity') {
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

  return (
    <div className="w-full flex flex-col gap-3">
      {/* Above the choices: under them the reason is off the window, and the press looks like it did nothing. */}
      {agyInstall.error !== null && !agyWaitLeft && <ErrorState mode="recoverable" variant="inline" message={`${AGY_INSTALL_FAILED} ${agyInstall.error}`.trim()} onRetry={() => pick('antigravity')} />}
      <SignInChoices chatGpt={isChatGptSupported()} antigravity={antigravity} antigravityInstallHere={offer.installHere} onPick={pick} offline={offline} lastWay={lastWay} onBack={() => { setLastWay(null); onCancel(); }} onJoin={onJoin} />
      <p className="text-sm text-fg-muted text-center">You can change this at any time.</p>
    </div>
  );
}


/** A failed step: a plain sentence and Retry; the raw message (URLs, tool names) is folded
 *  under "Show details", never the headline. */
function SetupStopped({ sentence, detail, plain, busy, onRetry, onWithoutGit, onReport }: { onReport?: () => void; sentence: string; detail: string; /** `detail` is a sentence written for the person: shown, not folded. */ plain?: boolean; busy: boolean; onRetry: () => void; onWithoutGit?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="brand-card w-full p-6 flex flex-col gap-5" role="alert">
      <div className="flex items-center justify-center gap-4">
        <span className="brand-stop" aria-hidden>
          <svg viewBox="0 0 24 24" width={22} height={22} fill="none" stroke="currentColor" strokeWidth={2.6} strokeLinecap="round"><path d="M12 6v7.5M12 18h.01" /></svg>
        </span>
        <div className="min-w-0">
          <h2 className="brand-heading text-xl text-fg">Setup stopped</h2>
          <p className="text-sm text-fg-dim">{sentence}</p>
          {plain && <p className="text-sm text-fg select-text break-words">{detail}</p>}
        </div>
      </div>
      <Button variant="primary" size="lg" className="brand-primary w-full" onClick={onRetry} disabled={busy}>
        {busy ? 'Trying again…' : 'Try again'}
      </Button>
      {onWithoutGit && <Button variant="secondary" size="lg" className="w-full -mt-2" onClick={onWithoutGit} disabled={busy}>Continue without Git</Button>}
      {onReport && <Button variant="secondary" size="lg" className="w-full -mt-2" onClick={onReport}>Report bug</Button>}
      {!plain && <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="self-center text-sm text-fg-muted hover:text-fg transition-colors">
        {open ? 'Hide details' : 'Show details'}
      </button>}
      {!plain && open && <p className="w-full text-left text-xs text-fg-dim leading-relaxed select-text break-words bg-well rounded-lg p-3">{detail}</p>}
    </section>
  );
}


function CompletionCard({ reopened }: { reopened: boolean }) {
  return (
    <div className="flex flex-col items-center gap-2 text-center">
      <h2 className="brand-heading text-2xl text-fg">You're all set</h2>
      {/* The tour is armed for a new install only, and never in the phone app (App.tsx, guide-state.ts). */}
      {!reopened && !guideOffHere() && <p className="text-sm text-fg-dim">Your assistant will show you around once the app opens.</p>}
      <div className="flex items-center justify-center gap-2 text-xs text-fg-muted pt-1">
        <BrailleSpinner size="sm" />
        <span>Opening YouCoded…</span>
      </div>
    </div>
  );
}


interface FirstRunViewProps {
  /** `reopened`: an existing install signing in again, not a new one. */
  onComplete: (reopened?: boolean) => void;
  /** Drawn by the gate while the phone's assistant is still starting: nothing here may ask it anything yet. */
  beforeBackend?: boolean;
}

/** What setup shows while nothing is known yet: its sign-in choices, which is where a phone always lands. */
const CHOICES_FIRST: FirstRunState = { currentStep: 'AUTHENTICATE', prerequisites: [], overallProgress: 0, statusMessage: '', authMode: 'none', authComplete: false };

export default function FirstRunView({ onComplete, beforeBackend = false }: FirstRunViewProps) {
  // Photo-only build: the step comes from `?firstRun=`, so opening is a no-op.
  useScreenOpen('first-run', () => {});
  const [told, setState] = useState<FirstRunState | null>(null);
  // The Android app opens on the choices and leaves them up while the assistant starts and checks its tools; a press
  // meanwhile waits (early-setup.ts). Everything else draws only what setup has said.
  const early = useEarlySetup();
  const checking = !told || told.currentStep === 'DETECT_PREREQUISITES' || told.currentStep === 'INSTALL_PREREQUISITES';
  const waiting = early.waiting && checking && !(told && isStopped(told));
  const state = waiting ? CHOICES_FIRST : told;
  useEffect(() => { if (early.waiting && !waiting) setEarlySetup({ waiting: false, open: null }); }, [early.waiting, waiting]);
  const backend = usePhoneBackend();
  const startFailed = startsOnSetup() && backend.state === 'failed' ? backend : null;

  // First launch has no theme: the screen paints the brand palette, and the page under it is
  // held on Light until ThemeProvider takes over.
  useEffect(() => {
    const root = document.documentElement;
    const prev = root.getAttribute('data-theme');
    root.setAttribute('data-theme', 'light');
    return () => {
      if (prev) root.setAttribute('data-theme', prev);
      else root.removeAttribute('data-theme');
    };
  }, []);

  useEffect(() => {
    if (beforeBackend) return undefined;
    const api = (window as any).claude.firstRun;

    api.getState().then((s: FirstRunState) => setState(s));

    const handler = api.onStateChanged((s: FirstRunState) => setState(s));

    return () => {
      window.claude.off('first-run:state', handler);
    };
  }, [beforeBackend]);

  // Wait 1.5s on a terminal step before handing off to the main app.
  useEffect(() => {
    if (!state) return;
    if (state.currentStep === 'LAUNCH_WIZARD' || state.currentStep === 'COMPLETE') {
      const timer = setTimeout(() => onComplete(!!state.reopened), 1500);
      return () => clearTimeout(timer);
    }
  }, [state?.currentStep]); // eslint-disable-line react-hooks/exhaustive-deps

  // The first chat opens on whatever setup ended on, so it does not open on a login that was
  // never made. Once per mount; never delays the hand-off.
  const remembered = useRef(false);
  useEffect(() => {
    const ended = state && !remembered.current ? setupEndedOn(state) : null;
    if (!ended) return;
    remembered.current = true;
    rememberSetupChoice(ended);
  }, [state?.currentStep, state?.authMode, state?.setupProvider]);

  // Disable retry while anything installs: two installers would collide on one download. Not for a
  // cancelled sign-in's install still finishing on the sign-in step: retry there only repeats a sign-in.
  const leftover = (name: string) => state?.currentStep === 'AUTHENTICATE' && state.authMode === 'none' && (name === 'claude' || name === 'node');
  const busy = !!state?.prerequisites.some(
    (p) => (p.status === 'installing' || p.status === 'checking') && !leftover(p.name),
  );

  const handleRetry = useCallback(() => {
    if (busy) return;
    window.claude.firstRun.retry();
  }, [busy]);

  const handleOAuth = useCallback(() => {
    window.claude.firstRun.startAuth('oauth');
  }, []);

  const handleChatGpt = useCallback(() => {
    window.claude.firstRun.startAuth('chatgpt');
  }, []);

  const handleCancelAuth = useCallback(() => {
    window.claude.firstRun.cancelAuth?.();
  }, []);

  const handleOpenRouter = useCallback(() => {
    window.claude.firstRun.startAuth('openrouter');
  }, []);

  const handleAntigravity = useCallback(() => {
    window.claude.firstRun.startAuth('antigravity');
  }, []);

  // Returned so the key page can show it is checking.
  const handleApiKey = useCallback((key: string, service: KeyService) => window.claude.firstRun.submitApiKey(key, service), []);

  const launching =
    state?.currentStep === 'LAUNCH_WIZARD' || state?.currentStep === 'COMPLETE';

  const stopped = !!state && isStopped(state);
  // A later Try again must not open a browser for a press made before setup stopped.
  useEffect(() => { if (stopped && earlySetup().pressed) setEarlySetup({ pressed: null }); }, [stopped]);
  const { heading, line } = state ? describeStep(state) : { heading: '', line: null };
  const installing = state?.currentStep === 'DETECT_PREREQUISITES' || state?.currentStep === 'INSTALL_PREREQUISITES';

  // (the Mesh starts after the window: the gate's own hook keeps asking until it is up)
  const canPair = useMeshOn(!beforeBackend && !waiting && state?.currentStep === 'AUTHENTICATE');
  const [pairing, setPairing] = useState(false);
  // Paired: into the app with no assistant here; its chats on the other device can be watched.
  const paired = useCallback(() => { setPairing(false); void window.claude.firstRun.skip(); }, []);

  return (
    // Setup has no theme yet, so .brand-surface supplies the brand palette.
    <div className="brand-surface absolute inset-0">
    {/* The scroller is inside the surface: a scroll-fade mask on the surface would fade the
        background too. */}
    <div className="scroll-mask absolute inset-0 overflow-y-auto">
      {state && <ScreenMark name="first-run" />}
      {/* Fixed top, not centred: centring moved the logo whenever a step's height changed. */}
      <div className={`brand-stage${inPhoneApp() ? ' brand-stage--phone' : ''}`}>
        {/* The wordmark size follows the window so each step stays in view. */}
        <BrandWordmark size="clamp(44px, min(9.5vh, 17vw), 88px)" tagline="stack" />

        {launching ? (
          <CompletionCard reopened={!!state?.reopened} />
        ) : (
          <div className="brand-stage-body flex flex-col items-center gap-4 w-full max-w-md">
            {state && (
              <div className="text-center">
                {heading && (
                  <h1 className="brand-heading text-3xl max-sm:text-2xl text-fg inline-flex items-center gap-3">
                    {installing && !stopped && <BrailleSpinner size="3xl" />}
                    {heading}
                  </h1>
                )}
                {line && <p className="mt-1 text-sm text-fg-dim">{line}</p>}
              </div>
            )}

            {/* No bar while setup is stopped, so nothing looks busy. */}
            {state && installing && !stopped && <ProgressBar percent={state.overallProgress} />}

            {/* Above the sign-in choices, or the reason lands below the fold. Retry only when re-running the install
                can help (canRetry), not for a refused key. */}
            {stopped && state?.lastError && <SetupStopped
              sentence={stoppedSentence(state)}
              detail={state.lastError}
              // A failed sign-in's reason is a sentence for the person, except a status read that threw.
              plain={state.prerequisites.some((p) => p.name === 'auth' && p.status === 'failed') && !state.lastError.startsWith('Couldn’t check the sign-in')}
              busy={busy}
              onRetry={handleRetry}
              onWithoutGit={state.prerequisites.some((p) => p.name === 'git' && p.status === 'failed')
                ? () => { void window.claude.firstRun.continueWithoutGit(); } : undefined}
            />}
            {/* An offline sign-in shows its notice in SignInChoices instead. */}
            {state?.lastError && !stopped && !state.lastErrorOffline && (
              <FieldError as="p" size="2xs" className="text-center max-w-md">
                {state.lastError}
              </FieldError>
            )}

            {/* The assistant could not start: said here, where the choices were, never hidden behind them. */}
            {startFailed && (startFailed.outOfSpace
              ? <SetupStopped sentence="Your phone is out of storage space." detail="Free some space, then try again." plain busy={false} onRetry={retryPhoneBackend} />
              : <SetupStopped sentence="YouCoded couldn’t start its assistant." detail={startFailed.detail} busy={false} onRetry={retryPhoneBackend} onReport={showStartFailure} />)}

            {!startFailed && state?.currentStep === 'AUTHENTICATE' && (
              <AuthScreen
                authMode={state.authMode}
                onOAuth={handleOAuth}
                onChatGpt={handleChatGpt}
                onOpenRouter={handleOpenRouter}
                onAntigravity={handleAntigravity}
                onApiKey={handleApiKey}
                onCancel={handleCancelAuth}
                offline={!!state.lastErrorOffline}
                failed={!!state.lastError}
                claudeInstalling={state.prerequisites.some((p) => p.name === 'claude' && p.status === 'installing')}
                claudeInstall={state.claudeInstall}
                onJoin={canPair ? () => setPairing(true) : undefined}
              />
            )}
          </div>
        )}
      </div>

      {/* Its own copy: App shows this screen instead of itself. brand-tokens: keeps it light. */}
      {!beforeBackend && <AgyNoticeDialog className="brand-tokens" />}
      {pairing && <Suspense fallback={null}><SetupJoinDialog onClose={() => setPairing(false)} onPaired={paired} /></Suspense>}

    </div>
    <WindowStrip />
    </div>
  );
}
