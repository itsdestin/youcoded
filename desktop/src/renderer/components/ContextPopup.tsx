import { useState, useEffect } from 'react';
import { workbenchContextDesign } from '../workbench-mode';
import { createPortal } from 'react-dom';
import { Button, CARD_LEVEL_1, Dialog, SectionLabel, SegmentedTabs, Textarea } from './ui';
import { useEscClose } from '../hooks/use-esc-close';
import SettingsExplainer, { InfoIconButton, type ExplainerSection } from './SettingsExplainer';
import { useTheme } from '../state/theme-context';

// Card #342 design review (TEMPORARY — removed with the design switch once a design is
// picked): the candidate bodies, drawn only when the workbench passes ?contextDesign=.
import { ContextDesignBody, CONTEXT_DESIGN_SUBTITLE } from '../dev/workbench/compare/context-popup';

// Hint copy keyed to spec bands: > 60 plenty, 20–60 getting tight, < 20 very low.
// Thresholds are intentionally coarser than contextColor() — the copy describes
// user intent (when to act), not the indicator color.
function hintFor(pct: number): string {
  if (pct > 60) return 'Plenty of room — no action needed.';
  if (pct >= 20) return 'Getting tight — consider compacting soon.';
  return 'Very low — compact now or your assistant may start forgetting earlier context.';
}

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
    'Each chat has its own size: how much it can hold before your assistant summarizes it to keep going. A bigger size means fewer summaries, but each message can cost more on a paid account. New chats start at the size set in Assistant settings → Context; Claude Code and local-model chats use the size set there.',
  ],
};

export const CONTEXT_INFO_INTRO =
  "Context is your assistant’s short-term memory for this conversation. The percentage shows how much room it has left before it starts forgetting the earliest messages.";

export interface ContextPopupProps {
  open: boolean;
  onClose: () => void;
  sessionId: string | null;
  contextPercent: number | null;
  contextTokens: number | null;
  /** Dispatches a slash command through App.tsx's wrapper around dispatchSlashCommand. */
  onDispatch: (input: string) => void;
}

export default function ContextPopup({
  open,
  onClose,
  sessionId,
  contextPercent,
  contextTokens,
  onDispatch,
}: ContextPopupProps) {
  // Wire ESC key dismissal through the shared LIFO stack (EscCloseProvider).
  // Must be called unconditionally (React hooks rules) — soft-fails without a provider.
  useEscClose(open, onClose);

  // Status-bar pill display mode (percentage vs token counts). Read from the
  // theme context so the choice persists and syncs to peer windows like the
  // other appearance preferences.
  const { contextDisplay, setContextDisplay } = useTheme();

  // Reset transient view state when the popup closes so reopening always lands on the main view.
  useEffect(() => {
    if (!open) {
      setShowInfo(false);
      setCustomizing(false);
      setInstructions('');
    }
  }, [open]);

  // Track whether the user has opened the (i) explainer view.
  const [showInfo, setShowInfo] = useState(false);

  // customizing / instructions — not consumed until Task 6 where the chevron opens
  // an inline editor for custom compact instructions. Declared here to minimize churn.
  const [customizing, setCustomizing] = useState(false);
  const [instructions, setInstructions] = useState('');

  if (!open) return null;

  const pct = contextPercent ?? 0;

  return createPortal(
    <>
      {/* The explainer used to swap max-h-[85vh] for a hard h-[85vh], so opening
          it made the panel JUMP to full height and closing it snapped back.
          Dialog cannot express a fixed height, so both views now hug their
          content up to the same ceiling. */}
      <Dialog
        open
        onClose={onClose}
        // Design review (temporary): round-1/3 candidates need the 420-wide "panel" size to avoid scrolling.
        size={/^(rows|room|actions)/.test(workbenchContextDesign() ?? '') ? 'panel' : 'prompt'}
        // K12: the explainer no longer paints a header — Dialog does, and the
        // back chevron is Dialog's `onBack`, which tranche 2 added for exactly
        // this and which nothing had used until now.
        title={showInfo || workbenchContextDesign() === 'r7-info' ? 'About Context' : 'Context'}
        subtitle={!showInfo && workbenchContextDesign() ? CONTEXT_DESIGN_SUBTITLE[workbenchContextDesign()!] : undefined}
        onBack={showInfo || workbenchContextDesign() === 'r7-info' ? () => setShowInfo(false) : undefined}
        headerActions={showInfo || workbenchContextDesign() === 'r7-info' ? undefined : <InfoIconButton onClick={() => setShowInfo(true)} />}
        // The explainer takes the shell's scroll body (and its edge fades); the
        // main view still owns its own surface.
        // Design review (temporary): the candidate bodies are taller than today's, so they scroll too.
        scrollBody={showInfo || !!workbenchContextDesign()}
        screen="chat/context"
      >
        {showInfo ? (
          <SettingsExplainer intro={CONTEXT_INFO_INTRO} sections={CONTEXT_INFO_SECTIONS} />
        ) : workbenchContextDesign() ? (
          <ContextDesignBody id={workbenchContextDesign()!} />
        ) : (
          <>
            {/* WHY three labelled cards (final-review#ST-21/#PR-7, the one popup rule — group like
                About): the reading, the status-bar choice and the two actions with their line sat
                bare on the popup, split by a full-width line (guide: no line crosses a popup). The
                reading is the card about the popup's subject, so it is unlabelled; the actions get
                the label "This conversation", since both act on it. Same words and controls. */}
            <div className="px-4 py-4 space-y-4">
              {/* Current state */}
              <div className={`${CARD_LEVEL_1} p-3 text-center`}>
                <div className="text-3xl font-bold text-fg">
                  {contextPercent != null ? `${contextPercent}%` : '--'}
                </div>
                {contextTokens != null && (
                  <div className="text-xs text-fg-muted mt-1">
                    {/* `contextTokens` is the context WINDOW SIZE, not the remainder:
                        hook-scripts/statusline.sh sets it from `context_window_size`.
                        This line previously read "N tokens remaining", which reported
                        a full window on a nearly-exhausted session — the exact
                        misleading-number failure docs/error-message-standards.md
                        forbids. Both figures are shown, and the remaining count is
                        marked approximate because it is derived from an
                        already-rounded percentage. */}
                    {contextPercent != null && (
                      <>~{Math.round(contextTokens * (contextPercent / 100)).toLocaleString()} of </>
                    )}
                    {contextTokens.toLocaleString()} tokens remaining
                  </div>
                )}
                {contextPercent != null && (
                  <p className="text-xs text-fg-2 mt-2">{hintFor(contextPercent)}</p>
                )}
              </div>

              {/* Status-bar pill display mode. Lives here rather than in the
                  Preferences popup because this is where the user is already
                  thinking about the number the pill shows. Presentation only —
                  the color band is driven by the percentage in BOTH modes. */}
              <section>
                {/* SectionLabel: the design guide's section heading. */}
                <SectionLabel className="mb-2">
                  Status bar shows
                </SectionLabel>
                <div className={`${CARD_LEVEL_1} p-3`}>
                {/* WHY the shared tab strip (guide: "2–4 short choices / a view switch →
                    SegmentedTabs"): this was a hand-built two-button switch with its own
                    border, divider line and fixed corner — the only view switch in the app not
                    on the shared piece. `nested` because it sits inside a first-level card,
                    the same look Context and Session naming use in Assistant settings. Same
                    two choices, same stored value. */}
                <SegmentedTabs
                  variant="nested"
                  aria-label="Context pill display"
                  value={contextDisplay}
                  onChange={(id) => setContextDisplay(id as 'percent' | 'tokens')}
                  tabs={[
                    { id: 'percent', label: 'Percentage' },
                    { id: 'tokens', label: 'Token counts' },
                  ]}
                />
                <p className="text-2xs text-fg-muted mt-1 leading-snug">
                  {contextDisplay === 'percent'
                    ? 'Pill reads “Context: 45% Remaining”.'
                    : 'Pill reads “Context: 35.2k / 64k” — tokens used out of the window.'}
                </p>
                </div>
              </section>

            {/* Actions: default view shows split Compact + Clear; customizing shows the editor. */}
            <section>
            <SectionLabel className="mb-2">This conversation</SectionLabel>
            <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
              {customizing ? (
                <div className="space-y-2">
                  {/* WHY: field caption drops the spaced-caps eyebrow (labels
                      batch, guide: no spaced capitals). */}
                  <label htmlFor="compact-instructions" className="block text-xs font-medium text-fg-muted">
                    Keep these priorities (optional)
                  </label>
                  {/* Change 42: this was the `border-edge rounded-sm focus:ring-1`
                      recipe — the losing one of the two. It becomes FIELD:
                      border-edge-dim, rounded-lg, and focus by border rather than
                      ring. resize-none is the primitive's default. The Back /
                      Compact buttons stay in the row BELOW, so no InputGroup. */}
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
                      size="lg"
                      onClick={() => {
                        // Back resets draft so it doesn't leak if the user cancels then reopens.
                        setCustomizing(false);
                        setInstructions('');
                      }}
                      className="flex-1"
                    >
                      Back
                    </Button>
                    <Button
                      size="lg"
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
                <>
                  {/* Split-button: main = /compact, chevron = open inline editor. */}
                  <div>
                    {/* SPLIT BUTTON — a documented exception to "every button is a
                        <Button>" (spec §11.8 C, Destin's call). The two halves share
                        one clipped wrapper so the chevron reads as "options for THAT
                        action"; giving either half its own rounded-lg corner would put
                        a rounded edge inside the clip and break the seam. Kept
                        hand-rolled, but adopting the app's radius and the real
                        background-fade hover (was hover:opacity-90, which fades the
                        label too — spec change 53). Don't "finish" this by splitting
                        it into two Buttons; that was considered and rejected. */}
                    <div className="flex w-full rounded-lg overflow-hidden border border-accent">
                      <button
                        onClick={() => {
                          onDispatch('/compact');
                          onClose();
                        }}
                        disabled={!sessionId}
                        className="flex-1 py-2 px-3 text-sm font-medium bg-accent text-on-accent hover:bg-accent/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        Compact conversation
                      </button>
                      <button
                        onClick={() => setCustomizing(true)}
                        disabled={!sessionId}
                        aria-label="Customize compact instructions"
                        className="px-2 bg-accent text-on-accent border-l border-on-accent/30 hover:bg-accent/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center"
                      >
                        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M6 9l6 6 6-6" />
                        </svg>
                      </button>
                    </div>
                  </div>

                  {/* Clear secondary action.
                      danger-outline per spec change 73: /clear throws the whole
                      conversation away with no summary kept, but it used to look
                      like a plain neutral button sitting right under the harmless
                      Compact. The red outline is a deliberate escalation so the
                      consequence is visible before the click, not after. */}
                  <div>
                    <Button
                      variant="danger-outline"
                      size="lg"
                      onClick={() => {
                        onDispatch('/clear');
                        onClose();
                      }}
                      disabled={!sessionId}
                      className="w-full"
                    >
                      Clear and start over
                    </Button>
                    <p className="text-2xs text-fg-muted mt-1 leading-snug">
                      Erases the visible timeline and resets your assistant's memory for this session. No summary is kept.
                    </p>
                  </div>
                </>
              )}
            </div>
            </section>
            </div>
          </>
        )}
      </Dialog>
    </>,
    document.body,
  );
}
