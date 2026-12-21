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
import { AnchorTip, Button, Callout, CARD_LEVEL_1, CARD_LEVEL_2, Dialog, ErrorState, FieldError, InputGroup, OneJobCard, OneJobHint, OneJobLabel, OneJobText, SectionLabel, TextInput } from './ui';
import { plainMessage } from '../utils/ipc-error';
import BrailleSpinner from './BrailleSpinner';
import { PlanWindows, type PlanUsage } from './plan-windows';
import { invalidateProviderTypeCache } from '../hooks/use-provider-type';
import { getCapabilities } from '../platform';
import { startSignIn, cancelSignIn, resetSignIn, useSignInPhase, type SignInProvider } from '../state/provider-sign-in-store';
import { recheckExpiredSignIns } from '../hooks/useExpiredSignIns';
import { useScreenOpen, ScreenMark } from '../shoot-mode';

// The provider blocks of Settings → Assistant settings (2026-09-05). This file
// was the Model Providers popup — one row opening one dialog with four
// sections. That row and dialog are gone: the panel in assistant-settings/
// hosts each block on its own page (Claude Code · ChatGPT · OpenRouter · Local
// models · Web search), so the blocks are exported here and nothing else
// changed — same cards, same copy, same (i) explainers, only the frame around
// them. The file keeps its name so the ChatGPT sign-in branch, which reshapes
// these cards, merges without a rename conflict.

// Shared header for each section: bold name + an (i) explainer.
function SectionHeader({ title, info }: { title: string; info: { label: string; body: React.ReactNode } }) {
  return (
    <div className="flex items-center gap-1.5 mb-2.5">
      {/* K1: was the app's only text-sm/font-semibold section header, which read
          as a second dialog title rather than a section label.
          WHY SectionLabel (fix batch 1, 2026-09-24): design guide "Headings" →
          Small label — normal case, no letter-spacing, replacing the old
          hand-typed uppercase/tracking-wider eyebrow. */}
      <SectionLabel>{title}</SectionLabel>
      <AnchorTip label={info.label} title={title}>{info.body}</AnchorTip>
    </div>
  );
}

// One row shape for every provider (review 2026-09-05, P-1 "all providers
// formatted similarly with neutral treatment"): name · one status line in the
// same muted grey · one action on the right · optional plan bars underneath.
// No green "connected" text and no "Default engine" badge — the status line
// says the state in words and the plan bars say how much is left.
export function ProviderRow({ title, info, status, detail, notice, action, account, children, screen }: {
  title: string;
  /** The `shoot` name of this card (photo-only build): marks it so a picture of the
   *  page scrolls to this card instead of whatever sits at the top. */
  screen?: string;
  /** The (i) explainer, beside the name INSIDE the card (round 3, P-1): the
   *  eyebrow heading above the card repeated the name, so it is gone. */
  info?: { label: string; body: React.ReactNode };
  status?: React.ReactNode;
  /** WHY (status pills round, 2026-09-29; ui-status-pills#PL-1/PL-2): a card that
   *  needs attention says so in ONE notice box across its foot — the words and
   *  the buttons that fix it together, buttons inside at the right — instead of
   *  a status word up top, an error line below and the fix buttons somewhere
   *  else. The card's own top-right buttons step aside while it shows. */
  notice?: { tone: 'warning' | 'danger'; text: React.ReactNode; actions?: React.ReactNode } | null;
  /** A second line under the status: OpenAI's refusal reason, a hint. Tone
   *  'bad' is the destructive colour for a reason the user must read. */
  detail?: { text: React.ReactNode; tone?: 'muted' | 'bad' } | null;
  action?: React.ReactNode;
  /** Round 2 (R2-3): a "My account" button, top right, that opens the
   *  provider's own account page in the browser. Only passed when signed in —
   *  an account page is no use to someone who has no account here yet. */
  account?: string;
  children?: React.ReactNode;
}) {
  return (
    // Card-levels sweep (2026-09-27): LEVEL-1 — the Claude Code / ChatGPT /
    // OpenRouter cards on the Cloud providers page.
    <div className={`${CARD_LEVEL_1} px-3 py-2.5`}>
      {screen && <ScreenMark name={screen} />}
      {/* items-start: the button sits on the title line, top-right, not
          centred against however many lines the status grows to (P-1/P-2). */}
      {/* WHY stack only at phone width: sign-in/account buttons otherwise
          squeeze the provider name to zero and paint over it. Wide cards stay unchanged. */}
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
                onClick={() => void (window as any).claude.shell.openExternal(account)}>
                My account
              </Button>
            )}
            {!notice?.actions && action}
          </div>
        )}
      </div>
      {/* The detail line spans the whole card, under the buttons — not the
          column beside them. WHY: two buttons on the right squeezed a refused
          key's one-sentence warning into three short lines (review
          2026-09-18, R2-2: "could fit on a single line"). */}
      {/* WHY plain/FieldError, not text-destructive-fg (guide: no coloured
          body text for messages) */}
      {detail && (
        detail.tone === 'bad'
          ? <FieldError as="p" size="2xs" className="mt-0.5">{detail.text}</FieldError>
          : <p className="text-2xs mt-0.5 text-fg-muted">{detail.text}</p>
      )}
      {notice && (
        <div className="mt-2">
          <Callout tone={notice.tone} actions={notice.actions} compact>{notice.text}</Callout>
        </div>
      )}
      {children && <div className="mt-2.5">{children}</div>}
    </div>
  );
}

/** The Claude plan's windows, as the status bar receives them on status:data.
 *  Subscribed here (not threaded from App) because this popup lives three
 *  levels down Settings and nothing else on the way needs the number. */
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

// ── Sign-in notices (card #236) ──────────────────────────────────────────────

/** "Nov 23" — the day a sign-in ends, in the user's own locale. */
function endsLabel(iso: string): string | null {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/**
 * The notice across a provider card's foot for a sign-in that ran out or is under
 * way — the same words and buttons as the chat's card (SignInNotices.tsx), so
 * Settings and the chat always agree. Null when there is nothing to say.
 */
export function signInNotice(provider: SignInProvider, phase: ReturnType<typeof useSignInPhase>['phase'], expired: boolean, canSignIn: boolean, expiredText: string): ProviderNotice {
  const again = () => void startSignIn(provider);
  // While the browser is open the card's own status line says so (Waiting for the browser…) and
  // Cancel takes the top-right button — the same as the ChatGPT card always did. Not a notice:
  // nothing has gone wrong.
  if (phase === 'checking' || phase === 'waiting') return null;
  // Red like the other sign-in notices (review R-4/R-9).
  if (phase === 'offline') return { tone: 'danger', text: 'No internet connection. Connect, then try again.', actions: <Button size="sm" onClick={again}>Try again</Button> };
  // WHY "failed": same words as the chat's sign-in card (Destin, overnight review deck 2026-12-11).
  if (phase === 'failed') return { tone: 'danger', text: 'Signing in failed.', actions: <Button size="sm" onClick={again}>Try again</Button> };
  if (!expired || phase === 'signed-in') return null;
  // A phone or browser connected to the computer cannot start the sign-in (round 1 Q-remote).
  if (!canSignIn) return { tone: 'danger', text: `${expiredText} Sign in again from your host computer.` };
  // "Sign in", not "Sign in again" (review R-6).
  return { tone: 'danger', text: expiredText, actions: <Button size="sm" onClick={again}>Sign in</Button> };
}

type ProviderNotice = { tone: 'warning' | 'danger'; text: React.ReactNode; actions?: React.ReactNode } | null;

// ── 1. Claude Code ───────────────────────────────────────────────────────────

export function ClaudeCodeBlock({
  onOpenClaudePreferences,
  onCloseParent,
}: {
  onOpenClaudePreferences?: () => void;
  onCloseParent: () => void;
}) {
  // The LIVE sign-in, not the setup wizard's saved notes (2026-09-09). This card
  // used to read `FirstRunState.authComplete`, which is a record of what happened
  // during setup — so on every launch after the first it arrived with no auth
  // fields at all and the card said "Not set up yet" on a working install, while
  // the model menu greyed out every Claude model beside it. It also could never
  // notice a `/logout` typed in a terminal. `refresh` is passed on mount so
  // opening Settings always re-asks rather than trusting main's 60s cache.
  const { status, refresh } = useClaudeStatus();
  useEffect(() => { refresh(); }, [refresh]);
  // Opening the card forgets an earlier finished outcome so a NEW expiry shows its notice (review F1).
  useEffect(() => { resetSignIn('claude'); }, []);
  // Card #236: the shared sign-in flow, so pressing Sign in here and on the chat's card is one flow.
  const signInPhase = useSignInPhase('claude').phase;
  useEffect(() => { if (signInPhase === 'signed-in') refresh(); }, [signInPhase, refresh]);
  const canSignIn = getCapabilities().openExternal;

  const signedIn = status?.state === 'signed-in';
  const expired = status?.state === 'signed-in' && status.expired === true;
  // First-run local models (F-5): Claude Code now installs only when someone
  // chooses Claude, so a missing install is fixed here, in place.
  const [installing, setInstalling] = useState(false);
  // The installer's own words when it fails (docs/error-message-standards.md):
  // a refreshed "not installed" alone would say nothing about why.
  const [installError, setInstallError] = useState<string | null>(null);
  const installClaudeCode = async () => {
    setInstalling(true);
    setInstallError(null);
    try {
      const result = await (window as any).claude?.claudeCode?.install?.();
      if (result && result.success === false) setInstallError(result.error ?? 'Claude Code could not be installed.');
    } catch (e) {
      setInstallError(e instanceof Error ? e.message : 'Claude Code could not be installed.');
    } finally { setInstalling(false); refresh(); }
  };

  // Same three-part shape as the ChatGPT card below — plain-word status line (no
  // ●◐○ glyphs), a detail line for the one extra thing worth saying, one action
  // on the right — because the two sit on the same Cloud providers page and
  // Destin asked for them to read as one system (2026-09-09).
  let line: React.ReactNode = 'Checking…';
  let detail: { text: React.ReactNode; tone?: 'muted' | 'bad' } | null = null;
  if (status?.state === 'signed-in') {
    // Email on the status line, plan on the detail line — the ChatGPT card's
    // layout exactly. An API-key login has neither a plan nor (usually) an
    // email, so it says which kind of connection it is instead of promising
    // limits that do not exist.
    line = status.apiKey
      ? 'Connected with an Anthropic API key'
      // Card #236: an expired sign-in no longer claims "Signed in as …" (the ChatGPT card's words).
      : expired ? 'Sign-in expired'
      : status.email ? `Signed in as ${status.email}` : 'Signed in with your Claude account';
    // Card #236 (round 1 Q-warn-ahead, "a line in Settings"): when the sign-in ends, read
    // from Claude Code itself. Quiet: no dot, no pop-up, until it actually runs out.
    const ends = !expired && status.expiresAt ? endsLabel(status.expiresAt) : null;
    detail = status.apiKey ? { text: 'Billed per token — no plan limits.' }
      : expired ? null
      : { text: ends ? `${claudePlanLabel(status.plan)}. Sign-in expires ${ends}.` : claudePlanLabel(status.plan) };
  } else if (status?.state === 'signed-out') {
    line = 'Not signed in';
    detail = { text: "Your Claude plan's models, in YouCoded's assistant." };
  } else if (status?.state === 'not-installed') {
    // Never a guessed cause (docs/error-message-standards.md): the probe found
    // no `claude` on PATH, and that is exactly what this says. Signing in is
    // not the fix, so the words must not suggest it.
    // WHY not "Restart YouCoded to run setup again" any more (F-5): setup no
    // longer installs Claude Code for everyone, so a restart would not either.
    line = installing ? 'Installing Claude Code…' : 'Claude Code is not installed';
    detail = installing
      ? { text: 'Then you can sign in with your Claude plan.' }
      : installError
        ? { text: installError, tone: 'bad' }
        : { text: 'Install it to use Claude models.' };
  } else if (status?.state === 'not-possible') {
    // An iPhone (2026-11-25): Claude Code is a program and this device cannot run one, so there is nothing to
    // install or sign in to here. Say what is true and where a Claude plan does work.
    line = 'Runs on a computer';
    detail = { text: 'Claude Code can’t run on an iPhone. To use your Claude plan here, connect this iPhone to YouCoded on your computer.' };
  } else if (status?.state === 'unknown') {
    // The probe ran and could not answer. We do not know, so we do not claim —
    // and everything keeps working, because "unknown" never blocks a model.
    line = "Signed-in state couldn't be read";
    detail = { text: 'Your models still work; this line will catch up.' };
  }
  // Card #236: a sign-in under way (from here or the chat's card) says so on the status line.
  if (signInPhase === 'checking' || signInPhase === 'waiting') {
    line = <span className="inline-flex items-center gap-1.5"><BrailleSpinner size="sm" />Waiting for the browser…</span>;
    detail = null;
  }
  const claudeUsage = useClaudePlanUsage();
  const [signOutOpen, setSignOutOpen] = useState(false);
  // photo-only build: `claudeCodeStatus` defaults to signed-in, so the Sign out
  // button (and this dialog) are on the Cloud page with no params needed.
  useScreenOpen('settings/assistant/cloud/claude-code/sign-out', () => setSignOutOpen(true));

  return (
    <>
      {/* P-1 (2026-09-05): no eyebrow heading — the card's own name is the
          label, and the (i) sits beside it. Same row as ChatGPT and OpenRouter. */}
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
        // Card #236: an expired sign-in, or a sign-in under way, is one notice across the card's foot with its fix inside.
        notice={signInNotice('claude', signInPhase, expired, canSignIn, 'Your Claude sign-in has expired.')}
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
            {/* Card #236 (last, so the filled button sits at the right): until now the app could not sign Claude Code in after first launch at all. */}
            {status?.state === 'signed-out' && canSignIn && signInPhase === 'idle' && (
              <Button size="sm" onClick={() => void startSignIn('claude')}>Sign in</Button>
            )}
            {status?.state === 'not-installed' && (
              <Button variant="secondary" size="sm" onClick={installClaudeCode} disabled={installing}>
                {installing ? 'Installing…' : 'Install Claude Code'}
              </Button>
            )}
          </>
        }
      >
        {/* Plan bars only for a real plan — an API-key login has no windows to draw. */}
        {status?.state === 'signed-in' && !status.apiKey && <PlanWindows usage={claudeUsage} />}
      </ProviderRow>

      {/* Round 3 (R3-5, pick a): the button stays, but nothing here signs you
          out. Claude Code owns its own login, and the app has never had a way
          to clear it — the CLI's /logout is a terminal-only screen, which is
          exactly what the command list already tells people. So this says
          where to go, in the same words. */}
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
// Sign in with ChatGPT (design 2026-09-04, questions deck Q-1a/Q-2a/Q-6a): the
// user's own ChatGPT plan, used by YouCoded's assistant. A sign-in, not a key —
// so this is its own block with the Claude Code and OpenRouter rows for
// neighbours, not a row in the API-key list below. The (i) carries the one
// honest sentence about the footing (Q-6a): OpenAI welcomes this out loud but
// has not written it into its terms.

/** Reads the account state through the real `chatgpt` namespace —
 *  reached with a cast like `firstRun`, until it joins the typed bridge. */
function chatGptApi(): {
  status: () => Promise<ChatGptAccountStatus>;
  signIn: () => Promise<boolean>;
  cancelSignIn: () => Promise<boolean>;
  signOut: () => Promise<boolean>;
} {
  return (window as any).claude.chatgpt;
}

export function ChatGptBlock() {
  useScreenOpen('settings/assistant/cloud/chatgpt', () => {}); // photo-only build: the card is on the Cloud page already
  // Kill switch (ChatGPT sign-in design §6): `YOUCODED_CHATGPT=0` makes preload
  // report `chatgpt.supported: false`, and the card must disappear with it —
  // the main side refuses the plan's models in that build, so a card offering
  // the sign-in would be a dead button. Read as `=== true` (the
  // native.supported pattern), so a shim with no `chatgpt` namespace at all
  // hides it too; the workbench mock declares `supported: true` so the review
  // rig sees it.
  //
  // WHY it lives HERE and not in the caller: master put this test in the Model
  // Providers popup, which Assistant settings deletes — the card is now mounted
  // straight onto the Cloud providers page, so the gate travels with the card
  // or it does not exist at all. Merged 2026-09-07.
  const supported = (window as any).claude?.chatgpt?.supported === true;
  // WHY: the account is visible remotely too, but OAuth must open a browser on
  // the backend's own device. Android local has this ability; visiting clients do not.
  const canSignIn = getCapabilities().openExternal;
  const signInPhase = useSignInPhase('chatgpt').phase;
  useEffect(() => { resetSignIn('chatgpt'); }, []); // review F1: a new expiry must not hide behind an old outcome
  const [status, setStatus] = useState<ChatGptAccountStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try { setStatus(await chatGptApi().status()); }
    catch (e) { setNote(e instanceof Error ? e.message : 'Could not read the ChatGPT sign-in state.'); }
  }, []);
  // A sign-in finished through the shared flow (here or on the chat's card) re-reads the account.
  useEffect(() => { if (signInPhase === 'signed-in') void refresh(); }, [signInPhase, refresh]);
  // Gated: a build with ChatGPT switched off must not call its IPC at all —
  // the card is gone, not merely blank (guarded by plan-windows-other.test).
  useEffect(() => { if (!supported) return; void refresh(); }, [refresh, supported]);

  // Every state change this card observes (signed-out → waiting → signed-in,
  // a sign-out, a block) changes which provider rows exist, and the status
  // bar's chips and /usage resolve a session's plan through a cached copy of
  // those rows (hooks/use-provider-type.ts). Drop that cache on the
  // transition so a session started right after signing in gets its chips
  // without an app reload (design §4.9 / review R3-4). The first read
  // (null → something) is skipped: nothing changed, the card just mounted.
  const lastState = useRef<ChatGptAccountStatus['state'] | null>(null);
  useEffect(() => {
    const next = status?.state ?? null;
    if (lastState.current !== null && next !== null && next !== lastState.current) invalidateProviderTypeCache();
    if (next !== null) lastState.current = next;
  }, [status?.state]);

  // While the browser round-trip is open, poll — the sign-in completes in a
  // tab this app does not own, so nothing else tells the row it is done.
  useEffect(() => {
    if (status?.state !== 'waiting') return;
    const t = setInterval(() => { void refresh(); }, 1000);
    return () => clearInterval(t);
  }, [status?.state, refresh]);

  // WHY: backing out of the ChatGPT page in the browser sends nothing back to
  // the app, so the row said "Waiting for the browser…" forever (2026-11-01
  // phone test). When the user returns to the app and the sign-in still has not
  // landed, cancel it so the row offers "Sign in with ChatGPT" again.
  // The 8s floor + 2.5s grace keep a quick alt-tab, or a sign-in finishing
  // right as the app regains focus, from being cancelled by mistake.
  useEffect(() => {
    if (status?.state !== 'waiting') return;
    const since = Date.now();
    let grace: ReturnType<typeof setTimeout> | undefined;
    const onBack = () => {
      if (document.visibilityState === 'hidden' || Date.now() - since < 8000) return;
      clearTimeout(grace);
      grace = setTimeout(async () => {
        try {
          const now = await chatGptApi().status();
          if (now.state === 'waiting') await chatGptApi().cancelSignIn();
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
  }, [status?.state, refresh]);

  const run = async (verb: () => Promise<boolean>, failText: string) => {
    setBusy(true);
    setNote(null);
    try {
      const ok = await verb();
      if (!ok) setNote(failText);
      await refresh();
      // Belt and braces with the transition effect above: a sign-out that
      // lands on the same state it left (a refused sign-in) still changed the
      // rows main will report.
      invalidateProviderTypeCache();
    } catch (e) {
      setNote(e instanceof Error ? e.message : failText);
    } finally {
      setBusy(false);
    }
  };

  // Plain-word status line — no glyphs (the app's standing rule) — and, for
  // the one state with a second thing to say, a detail line under it.
  let line: React.ReactNode = 'Checking…';
  let detail: { text: React.ReactNode; tone?: 'muted' | 'bad' } | null = null;
  // The official route (OpenAI's own Sign in with ChatGPT; built in but off
  // until the Codex route breaks — Destin, 2026-10-05) cannot read the plan's
  // name or usage, so its card points at ChatGPT's usage page instead.
  const official = status?.state === 'signed-in' && status.route === 'official';
  if (status?.state === 'signed-in') {
    // Email on the status line, plan on the detail line: the two together
    // wrapped onto a second line beside the button (round-2 self-check).
    line = `Signed in as ${status.email}`;
    // Official route: no plan name to show, and no extra line in its place
    // (review R-1, Destin 2026-10-06: "remove the extra copy line").
    detail = official ? null : { text: chatGptPlanLabel(status.plan) };
  } else if (status?.state === 'waiting') {
    line = (
      <span className="inline-flex items-center gap-1.5">
        <BrailleSpinner size="sm" />
        Waiting for the browser…
      </span>
    );
  } else if (status?.state === 'blocked') {
    // OpenAI's own words, verbatim — never a guessed cause.
    line = `Signed in as ${status.email}`;
    detail = { text: status.reason, tone: 'bad' };
  } else if (status?.state === 'signed-out' && status.expired) {
    // Card #236: OpenAI refused to renew it — say so, rather than "Not signed in" as if it never was.
    line = 'Sign-in expired';
  } else if (status?.state === 'signed-out' && status.reauth) {
    // Questions deck Q-2: a sign-in made the old way is asked for once more,
    // in plain words, rather than failing every message.
    line = 'Sign in again';
    detail = { text: 'ChatGPT sign-in has changed. Sign in once more to keep using your plan here.' };
  } else if (status?.state === 'signed-out') {
    line = 'Not signed in';
    detail = { text: "Your plan's models, in YouCoded's assistant." };
  }

  // One action per state (G-4): the primary is the sign-in; everything after
  // it is an outline peer.
  const action = status?.state === 'waiting' ? (
    <Button variant="secondary" size="sm" disabled={busy}
      onClick={() => void run(() => chatGptApi().cancelSignIn(), 'Could not cancel the sign-in.')}>
      Cancel
    </Button>
  ) : status?.state === 'signed-in' || status?.state === 'blocked' ? (
    <Button variant="secondary" size="sm" disabled={busy}
      onClick={() => void run(() => chatGptApi().signOut(), 'Could not sign out.')}>
      Sign out
    </Button>
  ) : canSignIn && !(status?.state === 'signed-out' && status.expired) && signInPhase === 'idle' ? (
    // Card #236: through the shared flow, which checks the connection before opening the browser.
    <Button size="sm" disabled={busy || !status} onClick={() => void startSignIn('chatgpt')}>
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
        // Blocked: OpenAI's reason and the one thing to do (Sign out) in one
        // danger box, like the OpenRouter card's broken key (ui-status-pills#PL-2).
        detail={note ? { text: note, tone: 'bad' } : status?.state === 'blocked' ? null : detail}
        // No button inside: nothing in the app can lift a block, and a Sign out
        // inside made the box twice as tall as its one sentence
        // (provider-notices#PN-4: "much taller than it needs to be") — it stays
        // with the card's other buttons at the top.
        notice={status?.state === 'blocked' && !note ? { tone: 'danger', text: status.reason }
          : signInNotice('chatgpt', signInPhase, status?.state === 'signed-out' && status.expired === true, canSignIn, 'Your ChatGPT sign-in has expired.')
            ?? (status?.state === 'signed-out' && !canSignIn ? { tone: 'warning', text: 'To connect ChatGPT, sign in on the host device.' } : null)}
        // Review R-1 (Destin, 2026-10-06): the official card keeps My Account
        // like today; Manage usage lives only on the limit message.
        account={status?.state === 'signed-in' || status?.state === 'blocked' ? 'https://chatgpt.com/#settings/Account' : undefined}
        action={action}
      >
        {/* The official route has no bars to draw; rendering the empty
            component would still leave a blank strip under the card. */}
        {status?.state === 'signed-in' && !official && <PlanWindows usage={status.usage} />}
      </ProviderRow>
    </>
  );
}

// ── 2. OpenRouter ────────────────────────────────────────────────────────────

/** "Sep 19" — the day a key's expiry passed, in the reader's own locale. */
function shortDate(iso: string | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** The card's words for what the app last learned about the saved key.
 *  WHY this exists: the card used to say "Connected" whenever a key was SAVED,
 *  so a dead key read as working until every message failed (Destin,
 *  2026-08-31). Now the status line says what OpenRouter actually answered,
 *  and a refused key says why and what to do — in the destructive tone, since
 *  nothing OpenRouter-backed works until it is fixed. */
function openRouterKeyWords(health: ProviderHealth | undefined, canSignIn = false): {
  status: string | null; detail: { text: string; tone?: 'muted' | 'bad' } | null; broken: boolean; unchecked?: boolean;
} {
  if (!health) return { status: 'Checking…', detail: null, broken: false };
  // No status for a key that works (PL-2: "no online status").
  if (health.verdict === 'verified') return { status: null, detail: null, broken: false };
  if (health.verdict === 'unchecked') {
    return {
      status: 'Key saved — not checked yet',
      // Short enough to sit on one line beside its buttons (provider-notices-2#PN2-1).
      detail: { text: 'Key saved, not checked yet.' },
      broken: false,
      unchecked: true,
    };
  }
  // No fix sentence any more (provider-notices-2#PN2-2): the buttons inside
  // the notice are the fix — Sign in / API Key, or Replace key over remote.
  void canSignIn;
  switch (health.reason) {
    case 'openrouter-key-expired': {
      const day = shortDate(health.expiresAt);
      return {
        status: 'Key expired',
        // One short line (PN2-2): the buttons beside it say what to do next.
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

/** Sign in with OpenRouter, reached with a cast like `chatgpt` above. */
function openRouterSignInApi(): {
  supported?: boolean;
  status: () => Promise<OpenRouterSignInStatus>;
  signIn: () => Promise<boolean>;
  cancelSignIn: () => Promise<boolean>;
} | undefined {
  return (window as any).claude?.openrouter;
}

export function OpenRouterBlock() {
  useScreenOpen('settings/assistant/cloud/openrouter', () => {}); // photo-only build: the card is on the Cloud page already
  // The OpenRouter builtin provider (stable id 'openrouter'). undefined = still
  // loading; null = not found (shouldn't happen — it's builtin).
  const [openrouter, setOpenrouter] = useState<ProviderStatus | null | undefined>(undefined);
  const [connectOpen, setConnectOpen] = useState(false);
  // photo-only build: the Connect/Replace-key modal, independent of sign-in
  // state (it's the manual paste-a-key route) — `openrouter` is already
  // resolved by the time `shoot` clicks through here.
  useScreenOpen('settings/assistant/cloud/openrouter/key', () => setConnectOpen(true));
  // "Paste a new key" on a chat's error card: open the key box as soon as this card is on screen (openrouter-key-request.ts).
  useEffect(() => {
    if (takeOpenRouterKeyRequest()) setConnectOpen(true);
    return onOpenRouterKeyRequest(() => { if (takeOpenRouterKeyRequest()) setConnectOpen(true); });
  }, []);
  // Sign in with OpenRouter (design §3.5). Gated on `supported === true` like
  // the ChatGPT card: over remote access there is no browser on this computer
  // for the phone to use, so the card keeps only the paste-a-key route there.
  const signInSupported = openRouterSignInApi()?.supported === true;
  const [signIn, setSignIn] = useState<OpenRouterSignInStatus>({ state: 'idle' });

  const refresh = useCallback(async () => {
    try {
      const list = await window.claude.providers.list() as ProviderStatus[];
      setOpenrouter(list.find((p) => p.id === 'openrouter' || p.type === 'openrouter') ?? null);
    } catch {
      setOpenrouter(null);
    }
  }, []);
  // Opening the page checks the saved key with OpenRouter, then re-reads the
  // row. WHY: this replaced the Test button (review 2026-09-18, SI-4: "no
  // buttons at bottom left") — the card is checked every time you look at it,
  // so there is nothing left to press. One small request, no credit spent.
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

  const readSignIn = useCallback(async () => {
    try { setSignIn(await openRouterSignInApi()!.status()); } catch { /* keep the last state */ }
  }, []);
  useEffect(() => { if (signInSupported) void readSignIn(); }, [signInSupported, readSignIn]);
  // While the browser is open, poll — the sign-in finishes in a tab this app
  // does not own. When it stops waiting, re-read the row (a new key, and its
  // check) and drop the cached provider types so a new session sees the models.
  const wasWaiting = useRef(false);
  useEffect(() => {
    if (signIn.state === 'waiting') {
      wasWaiting.current = true;
      const t = setInterval(() => { void readSignIn(); }, 1000);
      return () => clearInterval(t);
    }
    if (wasWaiting.current) {
      wasWaiting.current = false;
      void refresh();
      invalidateProviderTypeCache();
      recheckExpiredSignIns(); // review F5: the gear's dot looks again once this sign-in ends
    }
  }, [signIn.state, readSignIn, refresh]);

  // Card #236 (Q-offline-signin "stop and say so"): offline, the browser stays closed and the
  // card says why, instead of a tab that never loads and a timeout minutes later.
  const [offline, setOffline] = useState(false);
  const startSignIn = async () => {
    try {
      const net = await (window as any).claude?.network?.check?.();
      if (net?.online === false) { setOffline(true); return; }
    } catch { /* a failed check proves nothing — go on */ }
    setOffline(false);
    try {
      await openRouterSignInApi()!.signIn();
    } catch (e) {
      setSignIn({ state: 'failed', message: e instanceof Error ? e.message : 'Could not open the sign-in page.' });
      return;
    }
    await readSignIn();
  };
  // "Try again" on an unchecked key: the same check opening the page runs.
  const retest = async () => {
    try { if (openrouter?.id) await window.claude.providers.test(openrouter.id); } catch { /* the verdict below says what happened */ }
    await refresh();
  };
  const cancelSignIn = async () => {
    try { await openRouterSignInApi()!.cancelSignIn(); } catch { /* the poll shows the truth */ }
    await readSignIn();
  };

  const connected = openrouter?.hasKey === true;
  const words = openRouterKeyWords(openrouter?.health, signInSupported);
  const waiting = signIn.state === 'waiting';


  return (
    <>
      {/* OpenRouter connect state — the "To connect…" instructions + key entry
          now live inside the Connect modal, not an always-on banner. */}
      {/* Same row as Claude Code and ChatGPT above (P-1, 2026-09-05); its (i)
          moved into the card with the OPENROUTER/API eyebrow's removal (round 4). */}
      <div>
        <ProviderRow
          screen="settings/assistant/cloud/openrouter"
          title="OpenRouter"
          info={{
            label: 'About OpenRouter',
            body: (
              <>
                <p>
                  OpenRouter is a single gateway to hundreds of AI models — GPT, Gemini, Llama, and many
                  more — from different companies.
                </p>
                <p>
                  Instead of making a separate account with each one, you get one API key and YouCoded routes
                  your sessions through it. You pay OpenRouter directly for what you use. You can also add your
                  own direct provider keys or a custom endpoint below.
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
          ) : openrouter === undefined ? 'Checking…'
            // A key with a problem says so in the notice below, not twice (PL-1).
            : connected ? (words.broken || words.unchecked ? null : words.status) : 'Not connected'}
          // My account only for a key that works: with a refused key there is
          // no account connection to visit (review SI-4).
          account={connected && !waiting && !words.broken ? OPENROUTER_CREDITS_URL : undefined}
          detail={waiting ? null
            : signIn.state === 'failed' && signIn.message ? { text: signIn.message, tone: 'bad' }
            : null}
          // WHY one notice with its fix inside (ui-status-pills#PL-1/PL-2): a broken
          // key is the danger box holding the way back in; an unchecked key the
          // warning box holding Replace key and Try again (the filled one).
          notice={offline && !waiting ? { tone: 'danger', text: 'No internet connection. Connect, then try again.',
              actions: <Button size="sm" onClick={() => void startSignIn()}>Try again</Button> }
            : waiting || !connected || !(words.broken || words.unchecked) || !words.detail ? null : {
            tone: words.broken ? 'danger' : 'warning',
            text: words.detail.text,
            actions: words.broken ? (signInSupported ? (
              // Card #236: when the app recorded how it was connected, only that way back is offered.
              openrouter?.connectedVia === 'key' ? (
                <Button size="sm" onClick={() => setConnectOpen(true)}>API Key</Button>
              ) : openrouter?.connectedVia === 'browser' ? (
                <Button size="sm" onClick={() => void startSignIn()}>Sign in with OpenRouter</Button>
              ) : (
              <>
                <Button variant="secondary" size="sm" onClick={() => setConnectOpen(true)}>API Key</Button>
                <Button size="sm" onClick={() => void startSignIn()}>Sign in with OpenRouter</Button>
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
          action={waiting ? (
            <Button variant="secondary" size="sm" onClick={() => void cancelSignIn()}>
              Cancel
            </Button>
          ) : signInSupported && (!connected || words.broken) ? (
            // Two separate ways in, side by side (review SI-1/SI-5): API Key
            // opens the paste window, Sign in goes straight to the browser.
            // A refused key gets the same pair — it is "not connected" again.
            // Card #236: a refused key whose way of connecting was recorded offers only that way back.
            connected && words.broken && openrouter?.connectedVia === 'key' ? (
              <Button size="sm" onClick={() => setConnectOpen(true)}>API Key</Button>
            ) : connected && words.broken && openrouter?.connectedVia === 'browser' ? (
              <Button size="sm" onClick={() => void startSignIn()}>Sign in with OpenRouter</Button>
            ) : (
            <>
              <Button variant="secondary" size="sm" onClick={() => setConnectOpen(true)}>
                API Key
              </Button>
              <Button size="sm" onClick={() => void startSignIn()}>
                Sign in with OpenRouter
              </Button>
            </>
            )
          ) : connected ? (
            // A refused key makes Replace key the one thing to do, so it takes
            // the primary style; on a working key it stays an outline peer.
            <Button variant={words.broken ? 'primary' : 'secondary'} size="sm" onClick={() => setConnectOpen(true)}>
              Replace key
            </Button>
          ) : (
            <Button size="sm" onClick={() => setConnectOpen(true)}>
              Connect to OpenRouter
            </Button>
          )}
        />
      </div>

      {/* Other API providers — direct keys (Anthropic/OpenAI/Google) + custom
          endpoints. Embedded hides the openrouter + local-engine rows.
          No heading (Destin, 2026-10-21): the keys sit straight under OpenRouter,
          as cards of the same level as Claude / ChatGPT / OpenRouter. */}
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

// Mini modal: the "how to connect" steps + the API-key textbox, opened by the
// Connect-to-OpenRouter button. Layer 3 so it stacks above the L2 Model
// Providers popup. Saving sets the key and verifies it before closing.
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

  const save = async () => {
    const value = keyDraft.trim();
    if (!value) return;
    setBusy(true);
    setNote(null);
    try {
      // Check the NEW key before saving it. WHY: saving first meant a typo in
      // "Replace key" overwrote a working key with a dead one; now a key
      // OpenRouter refuses is never saved and the old one keeps working.
      const res: any = await window.claude.providers.test(providerId, value);
      if (res?.verdict === 'rejected') {
        setNote({ tone: 'bad', text: res?.message ?? "OpenRouter didn't accept this key." });
        return;
      }
      await window.claude.providers.setKey(providerId, value);
      await onSaved();
      recheckExpiredSignIns(); // review F5: a new key can clear the gear's red dot
      if (res?.ok) {
        setNote({ tone: 'ok', text: res?.message ?? 'Connected.' });
        setKeyDraft('');
        setTimeout(onClose, 700); // brief success flash, then close
      } else {
        // Unreachable (offline): the key is saved, not proven. Say so and stay
        // open, so the user sees why the card will read "not checked yet".
        setNote({ tone: 'bad', text: res?.message ?? "Saved, but OpenRouter couldn't be reached to check it." });
      }
    } catch (e) {
      setNote({ tone: 'bad', text: e instanceof Error ? e.message : 'Could not save the key.' });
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
          {/* WHY the shared one-job card (popup-cards-1#PC-1, popup-cards-2#A-1): the same width,
              12px words, named field and stacked buttons (Connect on top) as Rename session and
              Pick a handle — Destin: the three "basically have the same job/size" and should look
              it. Was 11px steps and a nameless box at 340px. Connect/Cancel stack because the
              popup is narrow (guide "Buttons"), which is also why this is not an InputGroup. */}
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
              {/* WHY plain/FieldError, not green/red text (guide: no coloured
                  body text for messages) */}
              {note && (
                note.tone === 'ok'
                  ? <OneJobHint>{note.text}</OneJobHint>
                  : <FieldError as="p" className="mt-1.5">{note.text}</FieldError>
              )}
            </div>
            {/* WHY the steps under the box (popup-cards-3#B-1, Destin: "the grey subtext should be below
                the text box in each for consistency"); step 3 says "above" to match. */}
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

// `withHeader`: the page that hosts this block already names it in its title
// line (with the same (i)), so the eyebrow is dropped there.
export function LocalModelsBlock({ withHeader = true }: { withHeader?: boolean } = {}) {
  return (
    <section>
      {withHeader && <SectionHeader title="Local models" info={LOCAL_MODELS_INFO} />}

      {/* Embedded: no standalone header (this section supplies it). */}
      <LocalModelsSection embedded />
      {/* Custom endpoints on this computer — Ollama, LM Studio — file here,
          not under the OpenRouter card (Destin, 2026-09-05). */}
      <div className="mt-2">
        <ProvidersSection embedded="local" />
      </div>
    </section>
  );
}

// ── 4. Search Providers ──────────────────────────────────────────────────────

// Search providers (native WebSearch keyed upgrades — spec §3.2). NOT model
// providers: Tavily/Exa have no languageModel(), so they live OUTSIDE
// ProviderRegistry/ADD_TYPE_OPTIONS on their own search:* IPC + SecretsStore-backed
// key store. Free search (Exa keyless → DuckDuckGo) works with no key at all; a
// key just makes web search faster and more reliable. search:* is untyped on the
// window.claude shape (like firstRun above), so we reach it via `any` casts.
type SearchBackendId = 'tavily' | 'exa';

// Per-backend copy: a one-line "why add a key" hint + the free-signup URL. Kept
// deliberately non-committal about tiers/quotas (they change) — see the
// "never write misleading text" workspace rule.
const SEARCH_BACKEND_META: Record<SearchBackendId, { hint: string; url: string }> = {
  tavily: { hint: 'Search API tuned for AI — a key makes it the first backend used.', url: 'https://tavily.com' },
  exa: { hint: 'Neural search for AI — a key upgrades the keyless free tier.', url: 'https://exa.ai' },
};

export const WEB_SEARCH_INFO = {
  label: 'About web search',
  body: (
    <>
      <p>
        When Claude searches the web, YouCoded runs the search itself — no extra account needed.
        It works for free out of the box using open search backends.
      </p>
      <p>
        Adding a free Tavily or Exa API key is optional. It makes web search faster and more
        reliable, especially when the free backends are busy. Your key is stored encrypted on this
        computer and never leaves it.
      </p>
    </>
  ),
};

export function SearchProvidersBlock({ withHeader = true, card = false }: { withHeader?: boolean; card?: boolean } = {}) {
  const [rows, setRows] = useState<Array<{ id: SearchBackendId; label: string; hasKey: boolean }>>([]);
  // Which backend's key input is open (only one at a time).
  const [editing, setEditing] = useState<SearchBackendId | null>(null);
  // The in-flight key text. Never held beyond save(): cleared on save/cancel and
  // never logged or persisted anywhere but through search.setKey.
  const [draft, setDraft] = useState('');
  const [testMsg, setTestMsg] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [busy, setBusy] = useState(false);

  // hasKey comes ONLY from list() — we never infer "connected" from local state.
  // WHY the failure is kept (error inventory 2026-09-10, Settings row 95): a failed read used to empty
  // the list, so the Tavily/Exa rows quietly vanished. Rows already on screen stay; the failure is shown.
  const [loadError, setLoadError] = useState<string | null>(null);
  const refresh = useCallback(() => (window as any).claude.search?.list()
    .then((r: Array<{ id: SearchBackendId; label: string; hasKey: boolean }>) => { setRows(r); setLoadError(null); })
    .catch((e: unknown) => setLoadError(plainMessage(e, 'the list did not come back'))), []);
  useEffect(() => { void refresh(); }, [refresh]);

  const openEditor = (id: SearchBackendId) => {
    setEditing(id);
    setDraft('');
    // Drop any stale test note for this row when reopening the editor.
    setTestMsg((m) => { const n = { ...m }; delete n[id]; return n; });
  };

  const save = async (id: SearchBackendId) => {
    const key = draft.trim();
    if (!key) return;
    setBusy(true);
    try {
      // testBackend() itself never throws, but the IPC channel underneath
      // (ipcRenderer.invoke) can still reject — so can setKey below. Catch both:
      // { ok, message } IS the logical result; a caught reject becomes an honest
      // note too. Only persist the key when the test actually passed.
      const res = await (window as any).claude.search.test(id, key) as { ok: boolean; message: string };
      if (!res.ok) {
        setTestMsg((m) => ({ ...m, [id]: { ok: false, text: res.message } }));
        return; // keep the input open with the rejection message
      }
      await (window as any).claude.search.setKey(id, key);
      // Success: the "Key saved" badge is the confirmation — drop the ok note so
      // it doesn't linger as a redundant line under the row.
      setTestMsg((m) => { const n = { ...m }; delete n[id]; return n; });
      setDraft('');
      setEditing(null);
      void refresh();
    } catch (e) {
      setTestMsg((m) => ({ ...m, [id]: { ok: false, text: e instanceof Error ? e.message : "Couldn't reach the search service." } }));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: SearchBackendId) => {
    setBusy(true);
    try {
      await (window as any).claude.search.removeKey(id);
      setTestMsg((m) => { const n = { ...m }; delete n[id]; return n; });
      void refresh();
    } catch (e) {
      setTestMsg((m) => ({ ...m, [id]: { ok: false, text: e instanceof Error ? e.message : "Couldn't reach the search service." } }));
    } finally {
      setBusy(false);
    }
  };

  // `card` (round 2, R2-1: "websearch should not be a bare header, but a card
  // that contains the tavily/exa cards. tight spacing on it") — the whole block
  // becomes one card on Assistant settings → General, with its name and (i)
  // inside it and the two backend rows one surface deeper. Everywhere else the
  // block keeps the bare-section shape the Model Providers popup gave it.
  return (
    <section className={card ? `${CARD_LEVEL_1} px-3 py-2.5` : undefined}>
      {card ? (
        <div className="flex items-center gap-1.5">
          <p className="text-xs text-fg font-medium">Web search</p>
          <AnchorTip label={WEB_SEARCH_INFO.label} title="Web search">{WEB_SEARCH_INFO.body}</AnchorTip>
        </div>
      ) : withHeader && <SectionHeader title="Web search" info={WEB_SEARCH_INFO} />}

      <p className={`text-3xs text-fg-muted leading-relaxed ${card ? 'mb-1.5' : 'mb-2.5'}`}>
        Web search works for free with no setup. Add an optional key to make it faster and more reliable.
      </p>

      {loadError && (
        <ErrorState variant="inline" className={card ? 'mb-1.5' : 'mb-2'} message={`Couldn't load the search options: ${loadError}`} onRetry={() => { void refresh(); }} />
      )}
      <div className={card ? 'space-y-1.5' : 'space-y-2'}>
        {rows.map((row) => {
          const meta = SEARCH_BACKEND_META[row.id];
          const isEditing = editing === row.id;
          const note = testMsg[row.id];
          return (
            <div key={row.id} className={card ? `${CARD_LEVEL_2} px-2.5 py-2` : `${CARD_LEVEL_1} px-3 py-2.5`}>
              <div className="flex items-center gap-3">
                <div className="flex-1 min-w-0">
                  <p className="text-xs text-fg font-medium">{row.label}</p>
                  <p className="text-3xs text-fg-muted">{meta.hint}</p>
                </div>
                {row.hasKey ? (
                  <div className="flex items-center gap-1.5 shrink-0">
                    {/* WHY plain text (guide: success lines lose their colour) */}
                    <span className="text-3xs font-medium text-fg-muted">Key saved</span>
                    {/* danger-outline per spec change 68: "Remove" reads the same
                        everywhere. This one was the neutral half of the
                        ProvidersSection(red)-vs-here(neutral) contradiction; it
                        deletes a stored API key, so it takes the red outline. */}
                    <Button variant="danger-outline" size="sm" onClick={() => void remove(row.id)} disabled={busy}>
                      Remove
                    </Button>
                  </div>
                ) : !isEditing ? (
                  // Disabled while ANY row's save/remove is in flight — otherwise
                  // opening this editor mid-save gets clobbered when the in-flight
                  // save resolves and clears editing/draft.
                  <Button size="sm" onClick={() => openEditor(row.id)} disabled={busy} className="shrink-0">
                    Add key
                  </Button>
                ) : null}
              </div>

              {isEditing && !row.hasKey && (
                <div className="mt-2 space-y-2">
                  {/* Change 77: Save moves INSIDE the field. Cancel stays outside
                      (one action per field), and so does the "Get a free key"
                      link, which is a navigation aid rather than a field action. */}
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
                      onClick={() => void (window as any).claude.shell.openExternal(meta.url)}
                      className="text-3xs text-accent hover:underline"
                    >
                      Get a free key
                    </button>
                    <Button variant="secondary" size="sm" onClick={() => { setEditing(null); setDraft(''); }}>
                      Cancel
                    </Button>
                  </div>
                </div>
              )}

              {/* WHY FieldError, not text-red-500 (guide: no coloured body
                  text for messages) */}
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
