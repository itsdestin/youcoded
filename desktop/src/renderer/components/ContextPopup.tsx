import { useState, useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button, CARD_LEVEL_1, Callout, Dialog, FieldError, SectionLabel, SegmentedTabs, Textarea } from './ui';
import type { ContextMode } from '../../shared/context-preferences';
import type { SessionContext } from '../../shared/types';
import { AGY_NOTICE_TITLE, agyNoticeWords } from '../../shared/agy-notice';
import { AgyTermsLink } from './AgyTermsLink';
import { getAgyNotice } from '../state/agy-notice';
import type { AutoCompactState } from '../../shared/claude-control-types';
import { setAutoCompactSize } from '../state/claude-control';
import { useEscClose } from '../hooks/use-esc-close';
import SettingsExplainer, { InfoIconButton, type ExplainerSection } from './SettingsExplainer';
import { useTheme } from '../state/theme-context';

// (The red/amber/green number colour went with small-fixes-3#SF3-10: status colour never colours
// words or numbers. The hint line under the number already says what the level means.)

// Explainer content — plain language for non-developer users.
// Uses curly apostrophes and em-dashes intentionally; do not replace with straight quotes or hyphens.
export const CONTEXT_INFO_SECTIONS: ExplainerSection[] = [
  {
    heading: 'Why it matters',
    paragraphs: [
      "The higher it is, the more your assistant remembers — every file you opened, every decision you made together, the full thread of what you’re building. When it gets low, your assistant may forget files you discussed earlier, lose track of decisions, or repeat questions it already asked. Running out mid-task usually means worse answers and extra back-and-forth.",
    ],
  },
  {
    heading: 'What fills it up',
    bullets: [
      { term: 'Your messages and your assistant’s replies', text: 'Every turn of the conversation stays in memory.' },
      { term: 'Tool output', text: "When your assistant reads files, runs commands, or lists directories, the results go into context too. This is usually the biggest contributor." },
      { term: 'Attached files and images', text: 'Anything you drag into the input bar.' },
      { term: 'Loaded skills', text: 'Installed skills contribute their instructions to every turn.' },
    ],
    paragraphs: ['Long sessions with lots of file reads fill it up fastest.'],
  },
  {
    heading: 'What to do when it gets low',
    bullets: [
      { term: 'Compact', text: 'Your assistant summarizes the conversation so far and keeps going in the same session. The thread stays alive. Use optional instructions to tell it what to prioritize keeping (e.g. code decisions vs. debugging output).' },
      { term: 'Clear', text: "Wipes the conversation and starts fresh in the same session. No summary is kept. Good when you’re switching to an unrelated task." },
      { term: 'New session', text: 'Opens a separate conversation from scratch and leaves this one intact. Good when you want to preserve this conversation’s state while working on something else. Use the + button in the session strip at the top of the window.' },
    ],
  },
];

// Card #342: the new first section. Wording is a draft; Destin edits it on the real
// screen after the build.
export const CONTEXT_INFO_SIZE: ExplainerSection = {
  heading: 'Size',
  paragraphs: [
    'Each chat has its own size: how much it can hold before your assistant summarizes it to keep going. A bigger size means fewer summaries, but each message can cost more on a paid account. New chats start at the size set in Assistant settings → Context. In a Claude Code chat, the size is Claude Code’s own auto-compact setting: changing it here also changes new chats with the same model. Local-model chats use the size set in Local models.',
  ],
};

export const CONTEXT_INFO_INTRO =
  "Context is your assistant’s short-term memory for this conversation. The percentage shows how much room it has left before it starts forgetting the earliest messages.";

export interface ContextPopupProps {
  open: boolean;
  onClose: () => void;
  sessionId: string | null;
  /** Percent of the window still free. */
  contextPercent: number | null;
  /** Tokens the chat holds now, when known. */
  usedTokens: number | null;
  /** The chat's whole window in tokens, when known. */
  windowTokens: number | null;
  /** Which runtime the chat runs on: a Claude Code chat's size is Claude Code's own. */
  provider: 'native' | 'claude' | 'antigravity';
  /** Card #342: how a native chat's size is decided (from the host's session record). */
  contextSize: SessionContext['contextSize'];
  /** A Claude Code chat's auto-compact size; absent until its status line has reported. */
  autoCompact?: AutoCompactState | null;
  /** Dispatches a slash command through App.tsx's wrapper around dispatchSlashCommand. */
  onDispatch: (input: string) => void;
}

// Card #342: the three sizes a ChatGPT/OpenRouter chat can run at. Labels are the round
// names the switch shows; the ring and status bar show the exact window (walkthrough
// choice "Round labels on the switch, exact size elsewhere").
const SIZE_TABS: { id: ContextMode; label: string }[] = [
  { id: 'standard', label: '250k' },
  { id: 'medium', label: '500k' },
  { id: 'long', label: '1M' },
];
const SIZE_LABEL: Record<ContextMode, string> = { standard: '250k', medium: '500k', long: '1M' };

/** 310k, 1.2M — short enough for the inside of the ring. */
function shortTokens(n: number): string {
  if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(1))}M`;
  return `${Math.round(n / 1000)}k`;
}

/** The ring (approved design, deck round 10): how full the chat is, with either the
 *  percent left or "used over window" inside it, following the status bar's choice. */
function ContextRing({ percent, used, window, display }: { percent: number | null; used: number | null; window: number | null; display: 'percent' | 'tokens' }) {
  const size = 44; const stroke = 2.5; const r = size / 2 - stroke; const c = 2 * Math.PI * r;
  const left = percent == null ? 0 : Math.max(0, Math.min(100, percent));
  const showCount = display === 'tokens' && used != null && window != null && window > 0;
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90" aria-hidden>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} className="stroke-current text-inset" />
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} strokeLinecap="round" className="stroke-current text-accent"
          strokeDasharray={`${(c * left) / 100} ${c}`} />
      </svg>
      {showCount ? (
        <span className="absolute inset-0 flex flex-col items-center justify-center leading-none tabular-nums tracking-tight" aria-label={`${shortTokens(used!)} of ${shortTokens(window!)} used`}>
          <span className="text-2xs font-semibold text-fg">{shortTokens(used!)}</span>
          <span className="w-5 border-t border-edge my-0.5" aria-hidden />
          <span className="text-2xs text-fg-muted">{shortTokens(window!)}</span>
        </span>
      ) : (
        <span className="absolute inset-0 flex items-center justify-center text-xs font-semibold text-fg tabular-nums" aria-label={percent == null ? 'Unknown' : `${left}% left`}>
          {percent == null ? '--' : `${left}%`}
        </span>
      )}
    </div>
  );
}

/** A size the user cannot change here, with where it is set. */
function FixedSize({ window, note, action }: { window: number | null; note: string; action?: ReactNode }) {
  return (
    <div className="flex-1 min-w-0 flex items-center justify-between gap-2">
      <div className="min-w-0">
        <div className="text-sm text-fg tabular-nums">{window != null ? shortTokens(window) : 'Unknown'}</div>
        <div className="text-2xs text-fg-muted">{note}</div>
      </div>
      {action}
    </div>
  );
}

// Card #342: what each refusal from the size change means, in words. Only causes the
// host actually reports are named (error-message standards: never invent a cause).
function sizeFailureText(reason: string, detail?: string): string {
  if (reason === 'turn-in-flight') return 'Your assistant is replying. Try again when it finishes.';
  if (reason === 'too-small') return 'That size is too small for this chat’s instructions and tools.';
  if (reason === 'nothing-to-compact') return 'There was nothing to summarize yet.';
  if (reason === 'interrupted') return 'The summary was stopped, so the size did not change.';
  if (reason === 'not-live') return 'This chat is not open, so its size could not change.';
  return detail ? `The size did not change: ${detail}` : 'The size did not change. Try again.';
}

// Claude Code's auto-compact sizes (Destin, 2026-12-16: 200k, 400k, 1M, always showing the real setting).
const AUTO_SIZES = [200_000, 400_000, 1_000_000];
// WHY: Claude Code starts summarizing a little before the size is full (measured ~33k before), so a chat this close is already past it.
const AUTO_HEADROOM = 33_000;
const AUTO_FAILURE = {
  busy: sizeFailureText('turn-in-flight'),
  failed: 'The size did not change. Try again.',
  unsure: 'Couldn’t tell whether the size changed. Check it before trying again.',
} as const;

export default function ContextPopup({
  open,
  onClose,
  sessionId,
  contextPercent,
  usedTokens,
  windowTokens,
  provider,
  contextSize,
  autoCompact = null,
  onDispatch,
}: ContextPopupProps) {
  // Wire ESC key dismissal through the shared LIFO stack (EscCloseProvider).
  // Must be called unconditionally (React hooks rules) — soft-fails without a provider.
  useEscClose(open, onClose);

  // Status-bar pill display mode (percentage vs token counts). Read from the
  // theme context so the choice persists and syncs to peer windows like the
  // other appearance preferences. The ring follows it too (walkthrough choice).
  const { contextDisplay, setContextDisplay } = useTheme();

  const [showInfo, setShowInfo] = useState(false);
  const [customizing, setCustomizing] = useState(false);
  const [instructions, setInstructions] = useState('');
  // Card #342 size change: `pending` is a smaller size awaiting "Summarize"; `working`
  // while a change (and its summary) runs; `failure` the last refusal, in words.
  const [pending, setPending] = useState<ContextMode | null>(null);
  const [working, setWorking] = useState<ContextMode | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  // Claude Code's size: `autoPending` awaits the "already past it" question; `autoChosen` is shown until the computer confirms it.
  const [autoPending, setAutoPending] = useState<number | null>(null);
  const [autoChosen, setAutoChosen] = useState<number | null>(null);
  const autoAsking = useRef(false);

  // Reset transient view state when the popup closes so reopening always lands on the main view.
  // `working` is left alone: a summary keeps running after the popup closes.
  useEffect(() => {
    if (!open) {
      setShowInfo(false);
      setCustomizing(false);
      setInstructions('');
      setPending(null);
      setFailure(null);
      setAutoPending(null);
    }
  }, [open]);
  useEffect(() => {
    if (autoChosen !== null) setAutoChosen(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the confirmed size replaces the one just picked
  }, [autoCompact?.size]);
  // A different chat's popup never shows the last chat's question or error.
  // `currentChat` lets an answer that comes back after a chat switch be dropped (review F3).
  const currentChat = useRef(sessionId);
  currentChat.current = sessionId;
  // WHY only when something is set (busy-app render budget): this popup stays mounted inside the
  // status bar, and even a same-value setState in an effect redraws the bar on every chat switch.
  useEffect(() => {
    if (pending !== null) setPending(null);
    if (failure !== null) setFailure(null);
    if (working !== null) setWorking(null);
    if (autoPending !== null) setAutoPending(null);
    if (autoChosen !== null) setAutoChosen(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset on a chat switch only
  }, [sessionId]);

  if (!open) return null;

  const changeSize = async (mode: ContextMode, summarize: boolean) => {
    if (!sessionId) return;
    setFailure(null);
    if (summarize) { setPending(null); setWorking(mode); }
    const asked = sessionId;
    try {
      const result = await window.claude.native.setContextSize(sessionId, mode, summarize);
      if (currentChat.current !== asked) return;
      if (result.status === 'needs-summary') setPending(mode);
      else if (result.status === 'failed') setFailure(sizeFailureText(result.reason, result.detail));
      else setPending(null);
    } catch (err) {
      if (currentChat.current !== asked) return;
      setFailure(sizeFailureText('error', err instanceof Error ? err.message : undefined));
    } finally {
      if (summarize && currentChat.current === asked) setWorking(null);
    }
  };

  const changeAutoSize = async (size: number) => {
    if (!sessionId) return;
    setFailure(null); setAutoPending(null); setAutoChosen(size);
    const asked = sessionId;
    autoAsking.current = true;
    const outcome = await setAutoCompactSize(sessionId, size);
    autoAsking.current = false;
    if (currentChat.current !== asked || outcome === 'done') return;
    setAutoChosen(null);
    setFailure(AUTO_FAILURE[outcome]);
  };
  const autoSizes = autoCompact
    // A size set elsewhere (the terminal allows any) gets its own tab: the switch always shows the real setting.
    ? [...new Set([...AUTO_SIZES.filter((n) => n <= autoCompact.modelWindow), autoCompact.size])].sort((x, y) => x - y) : [];
  const autoSwitch = provider === 'claude' && !!autoCompact?.enabled && !autoCompact.fixed && autoSizes.length > 1;

  const chosen = contextSize?.kind === 'chosen' ? contextSize : null;
  // WHY three cases: ChatGPT/OpenRouter chats choose their size here; a local model's
  // size is set in Local models; Claude Code and every other provider use the model's own.
  const sizeControl = autoSwitch ? (
    <div className="flex-1 min-w-0">
      <SegmentedTabs
        variant="nested"
        tall
        aria-label="Auto-compact at"
        tabs={autoSizes.map((n) => ({ id: String(n), label: shortTokens(n) }))}
        value={String(autoPending ?? autoChosen ?? autoCompact!.size)}
        onChange={(id) => {
          const size = Number(id);
          if (autoAsking.current) return;
          if (size === autoCompact!.size) { setAutoPending(null); setFailure(null); return; }
          if (usedTokens != null && usedTokens >= size - AUTO_HEADROOM) { setFailure(null); setAutoPending(size); return; }
          void changeAutoSize(size);
        }}
      />
    </div>
  ) : chosen ? (
    <div className="flex-1 min-w-0">
      <SegmentedTabs
        variant="nested"
        // WHY taller tabs (Destin, design round 9): the switch sits beside the ring and
        // should read as the same height.
        tall
        aria-label="This chat’s context size"
        tabs={SIZE_TABS}
        value={working ?? pending ?? chosen.mode}
        onChange={(id) => {
          if (working) return;
          // Picking the size the chat already has just closes an open question.
          if (id === chosen.mode) { setPending(null); setFailure(null); return; }
          void changeSize(id as ContextMode, false);
        }}
      />
    </div>
  ) : contextSize?.kind === 'local' ? (
    <FixedSize
      window={windowTokens}
      note="Set in Local models"
      action={<Button variant="secondary" size="sm" onClick={() => { onClose(); window.dispatchEvent(new CustomEvent('youcoded:open-model-providers')); }}>Change</Button>}
    />
  ) : (
    // WHY a named note per provider (was: Claude Code, else "this model"): Antigravity decides its own window, and says so. A Claude Code chat's
    // note also says where its auto-compact size comes from (master's auto-compact controls).
    <FixedSize window={windowTokens} note={provider === 'antigravity' ? 'Set by Antigravity' : provider !== 'claude' ? 'Set by this model'
      : autoCompact && !autoCompact.enabled ? 'Auto-compact is off in Claude Code'
        : autoCompact?.fixed ? 'Set on this computer, outside the app' : 'Set by Claude Code'} />
  );

  return createPortal(
    <>
      <Dialog
        open
        onClose={onClose}
        size="prompt"
        title={showInfo ? 'About Context' : 'Context'}
        onBack={showInfo ? () => setShowInfo(false) : undefined}
        headerActions={showInfo ? undefined : <InfoIconButton onClick={() => setShowInfo(true)} />}
        scrollBody={showInfo}
        screen="chat/context"
      >
        {showInfo ? (
          <SettingsExplainer intro={CONTEXT_INFO_INTRO} sections={[
            CONTEXT_INFO_SIZE, ...CONTEXT_INFO_SECTIONS,
            // The first-use notice stays findable here, in the same words (Destin, Q-6: "once, then in info").
            ...(provider === 'antigravity' ? [{ heading: AGY_NOTICE_TITLE, paragraphs: agyNoticeWords(getAgyNotice().plugin), link: <AgyTermsLink /> }] : []),
          ]} />
        ) : (
          // Card #342 approved design (deck round 10): one "Session management" card — the
          // ring beside the size switch, then Clear and Compact — and the status-bar choice
          // below it with no box of its own.
          <div className="px-4 py-4 space-y-4">
            <section className="space-y-2">
              <SectionLabel>Session management</SectionLabel>
              <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
                <div className="flex items-center gap-3">
                  <ContextRing percent={contextPercent} used={usedTokens} window={windowTokens} display={contextDisplay} />
                  {sizeControl}
                </div>
                {autoSwitch && autoPending === null && (
                  <p className="text-2xs text-fg-muted">Summarizes itself near this size. New chats with this model use it too. Bigger sizes use more of your plan.</p>
                )}
                {autoPending !== null && (
                  <Callout
                    tone="warning"
                    actionsPlacement="below"
                    actions={<>
                      <Button variant="secondary" size="sm" onClick={() => setAutoPending(null)}>Cancel</Button>
                      <Button size="sm" onClick={() => void changeAutoSize(autoPending)}>Use {shortTokens(autoPending)}</Button>
                    </>}
                  >
                    This chat holds {shortTokens(usedTokens ?? 0)}. At {shortTokens(autoPending)}, Claude Code will summarize it when you send your next message.
                  </Callout>
                )}
                {chosen?.capped && windowTokens != null && (
                  <p className="text-2xs text-fg-2">This model holds up to {shortTokens(windowTokens)}, so this chat uses {shortTokens(windowTokens)}.</p>
                )}
                {working && <p className="text-2xs text-fg-2" role="status">Summarizing to fit {SIZE_LABEL[working]}…</p>}
                {pending && (
                  <Callout
                    tone="warning"
                    actionsPlacement="below"
                    actions={<>
                      <Button variant="secondary" size="sm" onClick={() => setPending(null)}>Cancel</Button>
                      <Button size="sm" onClick={() => void changeSize(pending, true)}>Summarize</Button>
                    </>}
                  >
                    This chat holds {usedTokens != null ? shortTokens(usedTokens) : 'more'}, more than {SIZE_LABEL[pending]}. Summarize it to fit?
                  </Callout>
                )}
                {failure && <FieldError as="p" size="2xs">{failure}</FieldError>}
                {customizing ? (
                  <div className="space-y-2">
                    <label htmlFor="compact-instructions" className="block text-xs font-medium text-fg-muted">
                      Keep these priorities (optional)
                    </label>
                    <Textarea
                      id="compact-instructions"
                      size="md"
                      className="w-full"
                      value={instructions}
                      onChange={(e) => setInstructions(e.target.value)}
                      placeholder="e.g. keep code decisions and architecture; drop debugging output"
                      rows={3}
                      autoFocus
                    />
                    <div className="flex gap-2">
                      <Button
                        variant="secondary"
                        size="sm"
                        // Back resets draft so it doesn't leak if the user cancels then reopens.
                        onClick={() => { setCustomizing(false); setInstructions(''); }}
                        className="flex-1"
                      >
                        Back
                      </Button>
                      <Button
                        size="sm"
                        onClick={() => {
                          const trimmed = instructions.trim();
                          if (!trimmed || !sessionId) return;
                          onDispatch(`/compact ${trimmed}`);
                          onClose();
                        }}
                        disabled={!sessionId || instructions.trim().length === 0}
                        className="flex-1"
                      >
                        Compact with instructions
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-2 gap-2">
                    {/* Clear stays red-outlined (spec change 73): it throws the whole
                        conversation away with no summary kept. Outlined and on the left,
                        the filled Compact on the right (approved design). */}
                    <Button
                      variant="danger-outline"
                      className="w-full h-8"
                      onClick={() => { onDispatch('/clear'); onClose(); }}
                      disabled={!sessionId}
                      aria-label="Clear and start over"
                    >
                      Clear
                    </Button>
                    {/* SPLIT BUTTON — a documented exception to "every button is a
                        <Button>" (spec §11.8 C, Destin's call). The two halves share one
                        clipped wrapper so the chevron reads as "options for THAT action".
                        Don't "finish" this by splitting it into two Buttons; that was
                        considered and rejected. Smaller since card #342 (design round 8). */}
                    <div className="flex w-full rounded-control overflow-hidden border border-transparent">
                      <button
                        onClick={() => { onDispatch('/compact'); onClose(); }}
                        disabled={!sessionId}
                        className="flex-1 h-8 px-3 text-xs font-medium bg-accent text-on-accent hover:bg-accent/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        Compact
                      </button>
                      <button
                        onClick={() => setCustomizing(true)}
                        disabled={!sessionId}
                        aria-label="Customize compact instructions"
                        className="w-8 h-8 bg-accent text-on-accent border-l border-on-accent/30 hover:bg-accent/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center"
                      >
                        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M6 9l6 6 6-6" />
                        </svg>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </section>

            {/* Status-bar pill display mode. Presentation only — the colour band is
                driven by the percentage in both modes. No outer box (design round 8). */}
            <section className="space-y-2">
              <SectionLabel>Status bar shows</SectionLabel>
              <SegmentedTabs
                variant="nested"
                aria-label="Status bar shows"
                value={contextDisplay}
                onChange={(id) => setContextDisplay(id as 'percent' | 'tokens')}
                tabs={[
                  { id: 'percent', label: 'Percentage' },
                  { id: 'tokens', label: 'Count' },
                ]}
              />
            </section>
          </div>
        )}
      </Dialog>
    </>,
    document.body,
  );
}
