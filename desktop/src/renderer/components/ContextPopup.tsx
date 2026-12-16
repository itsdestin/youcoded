import { useState, useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button, CARD_LEVEL_1, Callout, Dialog, FieldError, SectionLabel, SegmentedTabs, Select, Slider, Textarea, Toggle } from './ui';
import type { ContextMode } from '../../shared/context-preferences';
import type { SessionContext } from '../../shared/types';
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
    'Each chat has its own size: how much it can hold before your assistant summarizes it to keep going. A bigger size means fewer summaries, but each message can cost more on a paid account. New chats start at the size set in Assistant settings → Context. Claude Code chats use Claude Code’s own size, and local-model chats the size set in Local models.',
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
  provider: 'native' | 'claude';
  /** Card #342: how a native chat's size is decided (from the host's session record). */
  contextSize: SessionContext['contextSize'];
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

// PROTOTYPE (design round, context-chip-autocompact): three drawings of the Claude Code auto-compact control, chosen by
// `?autoCompact=switch|menu|slider` in the workbench only. WHY here and not a mockup: Destin picks between real app screens.
// Nothing is saved; the two drawings he does not pick, and the address switch, are deleted when the real control is built.
const AUTO_WINDOW = 400_000;
const PROTO_HINT = 'New chats with this model use it too. Bigger sizes use more of your plan.';
function AutoCompactPrototype({ design, ring }: { design: string; ring: ReactNode }) {
  const [size, setSize] = useState<string>('auto');
  const hint = <p className="text-2xs text-fg-muted">{PROTO_HINT}</p>;
  if (design === 'menu') {
    const sizes = [100, 200, 300, 400, 500, 600, 700, 800, 900];
    return <>
      <div className="flex items-center gap-3">
        {ring}
        <div className="flex-1 min-w-0 flex items-center justify-between gap-3">
          <div className="min-w-0 text-sm text-fg whitespace-nowrap">Compact at</div>
          <div className="w-32 shrink-0">
            <Select aria-label="Auto-compact at" value={size} onChange={setSize}
              options={[{ value: 'auto', label: 'Auto (400k)' }, ...sizes.map((n) => ({ value: String(n), label: `${n}k` })), { value: '1000', label: '1M' }]} />
          </div>
        </div>
      </div>
      {hint}
    </>;
  }
  if (design === 'slider') {
    const auto = size === 'auto'; const n = auto ? AUTO_WINDOW / 1000 : Number(size);
    return <>
      <div className="flex items-center gap-3">
        {ring}
        <div className="flex-1 min-w-0 space-y-2">
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm text-fg">Compact at</span>
            <span className="flex items-center gap-2 text-xs text-fg-muted">Auto<Toggle checked={auto} onChange={(v: boolean) => setSize(v ? 'auto' : '400')} aria-label="Auto" /></span>
          </div>
          <div className="flex items-center gap-3">
            <Slider aria-label="Auto-compact at" min={100} max={1000} step={50} value={n} disabled={auto} onChange={(v) => setSize(String(v))} />
            <span className="w-9 text-right text-xs text-fg-muted tabular-nums">{n >= 1000 ? '1M' : `${n}k`}</span>
          </div>
        </div>
      </div>
      {hint}
    </>;
  }
  return <>
    <div className="flex items-center gap-3">
      {ring}
      <div className="flex-1 min-w-0">
        <SegmentedTabs variant="nested" tall aria-label="Auto-compact at" value={size} onChange={setSize}
          tabs={[{ id: 'auto', label: 'Auto' }, { id: '200', label: '200k' }, { id: '500', label: '500k' }, { id: '1000', label: '1M' }]} />
      </div>
    </div>
    <p className="text-2xs text-fg-muted">{size === 'auto' ? 'Auto compacts near 400k on this model. ' : ''}{PROTO_HINT}</p>
  </>;
}

export default function ContextPopup({
  open,
  onClose,
  sessionId,
  contextPercent,
  usedTokens,
  windowTokens,
  provider,
  contextSize,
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

  // Reset transient view state when the popup closes so reopening always lands on the main view.
  // `working` is left alone: a summary keeps running after the popup closes.
  useEffect(() => {
    if (!open) {
      setShowInfo(false);
      setCustomizing(false);
      setInstructions('');
      setPending(null);
      setFailure(null);
    }
  }, [open]);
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

  const protoDesign = provider === 'claude' ? new URLSearchParams(window.location.search).get('autoCompact') : null; // PROTOTYPE, see AutoCompactPrototype
  const chosen = contextSize?.kind === 'chosen' ? contextSize : null;
  // WHY three cases: ChatGPT/OpenRouter chats choose their size here; a local model's
  // size is set in Local models; Claude Code and every other provider use the model's own.
  const sizeControl = chosen ? (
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
    <FixedSize window={windowTokens} note={provider === 'claude' ? 'Set by Claude Code' : 'Set by this model'} />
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
          <SettingsExplainer intro={CONTEXT_INFO_INTRO} sections={[CONTEXT_INFO_SIZE, ...CONTEXT_INFO_SECTIONS]} />
        ) : (
          // Card #342 approved design (deck round 10): one "Session management" card — the
          // ring beside the size switch, then Clear and Compact — and the status-bar choice
          // below it with no box of its own.
          <div className="px-4 py-4 space-y-4">
            <section className="space-y-2">
              <SectionLabel>Session management</SectionLabel>
              <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
                {protoDesign ? <AutoCompactPrototype design={protoDesign} ring={<ContextRing percent={contextPercent} used={usedTokens} window={windowTokens} display={contextDisplay} />} /> : <div className="flex items-center gap-3">
                  <ContextRing percent={contextPercent} used={usedTokens} window={windowTokens} display={contextDisplay} />
                  {sizeControl}
                </div>}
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
