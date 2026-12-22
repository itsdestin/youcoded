// The AskUserQuestion card: pick or type an answer to each question, then Submit or Dismiss.
import { fingerSized } from '../../device';
import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { ToolCallState } from '../../../shared/types';
import { Button, Textarea } from '../ui';
import { isTypingTarget } from '../../utils/is-typing-target';
import { useCardKeysLive } from '../../state/card-keys-context';
import { usePopupOpen } from '../../hooks/use-esc-close';
import { useCompactSurface } from '../../state/compact-surface-context';
import { AskQuestionCompact } from '../AskQuestionCompact';
import { normalizeQuestions, OTHER, OTHER_LABEL, OTHER_DESCRIPTION, textPlaceholder } from '../ask-question-normalize';

// --- AskUserQuestion UI ---
// Claude Code's AskUserQuestion tool sends 1-4 multiple-choice questions.
// Unlike regular tools (allow/deny), we must collect the user's selections
// and return them via updatedInput.answers so Claude gets the actual answer.

// Ledger G-2 (2026-08-26 harness comparison): every other harness lets the user
// type their own answer; ours only offered the listed choices, and Dismiss ended
// the turn. The card now adds an "Other" row per question plus one text box
// whose placeholder flips between "Explain…" (Other picked — the text IS the
// answer, so it's required) and "Add a note…" (a listed option picked — the
// text is optional steering that rides along with the choice).
//
// The sentinel is an internal selection key only; it never reaches the model.
// A model-authored option literally labelled "__other__" would collide, which
// is not a real risk worth a second code path.

export function AskUserQuestionCard({ tool, requestId, onResponded, onFailed }: {
  tool: ToolCallState;
  requestId: string;
  onResponded?: () => void;
  onFailed?: () => void;
}) {
  // Fix: render (and echo back) the NORMALIZED questions, never the raw input —
  // see normalizeQuestions above. Memoized so the array identity is stable for
  // the hook deps below.
  const questions = useMemo(() => normalizeQuestions(tool.input), [tool.input]);
  // Antigravity questions are ours end to end like native ones (main/agy/questions.ts), so they answer by position too.
  const isNative = requestId.startsWith('native-') || requestId.startsWith('agy:');
  // WHY: native asks have independent request-local positions; Claude Code's
  // legacy answer map and card state were keyed by question wording. Q22 keeps
  // that CC behavior, including duplicates, without inventing CC transport IDs.
  const keyFor = (question: string, index: number) => isNative ? String(index) : question;
  const [answers, setAnswers] = useState<Record<string, Set<string>>>({});
  const [text, setText] = useState<Record<string, string>>({});
  const textRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});
  const [responding, setResponding] = useState(false);
  // Set when an answer got NO reply (the call rejected); cleared on the next try.
  // Same rule and sentence as PermissionButtons above (error inventory 2026-09-10, #3).
  const [unconfirmed, setUnconfirmed] = useState(false);
  // Track which question is "active" for keyboard nav, and which option is focused
  const [focusedOption, setFocusedOption] = useState(0);
  // The buddy's small window draws this card one question at a time (AskQuestionCompact).
  const compact = useCompactSurface();

  const allAnswered = questions.every((q, qi) => {
    const sel = answers[keyFor(q.question, qi)];
    if (!sel || sel.size === 0) return false;
    // "Other" with nothing typed is not an answer yet — Submit stays off until
    // the user explains, so the model never receives an empty "own answer".
    if (sel.has(OTHER) && !(text[keyFor(q.question, qi)] ?? '').trim()) return false;
    return true;
  });

  const handleSelect = useCallback((key: string, label: string, multiSelect: boolean) => {
    setAnswers(prev => {
      const current = prev[key] || new Set<string>();
      const next = new Set(current);
      if (multiSelect) {
        // Toggle for multi-select
        if (next.has(label)) next.delete(label);
        else next.add(label);
      } else {
        // Replace for single-select
        next.clear();
        next.add(label);
      }
      return { ...prev, [key]: next };
    });
    // Picking Other is an invitation to type — put the cursor in the box so the
    // user doesn't have to click twice. (Deselecting Other leaves focus alone.)
    if (label === OTHER) {
      requestAnimationFrame(() => textRefs.current[key]?.focus());
    }
  }, []);

  const handleSubmit = useCallback(async () => {
    if (!allAnswered || responding) return;
    setResponding(true);
    // Cleared on the next try, like handleDeny and PermissionButtons (code review F8).
    setUnconfirmed(false);
    // Build answers object: question text → "Label" or "Label1, Label2". When
    // Other is selected the typed text takes its place in the list (so a
    // multi-select can be "Charts, my own idea"); when it is NOT selected the
    // typed text becomes a note that rides alongside the choice.
    const answersObj: Record<string, string> = {};
    const notesObj: Record<string, string> = {};
    // Claude Code's own AskUserQuestion input carries free-text notes as
    // `annotations[question].notes` — send that shape too so a CC session
    // receives the note through the same contract its CLI uses.
    const annotationsObj: Record<string, { notes: string }> = {};
    // `picked` / `typed` (Antigravity only): its form takes the ticked options and the typed text apart, and the joined line cannot be split
    // again when a label holds a comma. Native and Claude Code answers are unchanged.
    const sendApart = requestId.startsWith('agy:');
    const orderedAnswers: Array<{ answer: string; note?: string; picked?: string[]; typed?: string }> = [];
    for (const [qi, q] of questions.entries()) {
      const key = keyFor(q.question, qi);
      const sel = answers[key] ?? new Set<string>();
      const typed = (text[key] ?? '').trim();
      const labels = Array.from(sel).filter((l) => l !== OTHER);
      const apart = sendApart ? { picked: [...labels], ...(typed ? { typed } : {}) } : {};
      if (sel.has(OTHER) && typed) labels.push(typed);
      answersObj[q.question] = labels.join(', ');
      orderedAnswers.push({ answer: labels.join(', '), ...(!sel.has(OTHER) && typed ? { note: typed } : {}), ...apart });
      if (!sel.has(OTHER) && typed) {
        notesObj[q.question] = typed;
        annotationsObj[q.question] = { notes: typed };
      }
    }
    const hasNotes = Object.keys(notesObj).length > 0;
    try {
      const delivered = await window.claude.session.respondToPermission(requestId, {
        decision: {
          behavior: 'allow',
          updatedInput: {
            questions,       // Echo back the (normalized) questions array
            answers: answersObj,
            ...(hasNotes ? { notes: notesObj, annotations: annotationsObj } : {}),
            // Only our own hosts (native, Antigravity) understand this field. Never add it to CC's
            // documented question-text-keyed response envelope.
            ...(isNative ? { orderedAnswers } : {}),
          },
        },
      });
      if (delivered === false) {
        setResponding(false);
        if (onFailed) onFailed();
        return;
      }
      if (onResponded) onResponded();
    } catch (err) {
      console.error('Failed to respond to AskUserQuestion:', err);
      setResponding(false);
      // WHY not onFailed (error inventory 2026-09-10, false message 3): a rejection got
      // NO reply and may still have run — the same reasoning as PermissionButtons above.
      // The card stays answerable and says the answer could not be confirmed.
      setUnconfirmed(true);
    }
  }, [allAnswered, responding, questions, answers, text, requestId, isNative, onResponded, onFailed]);

  const handleDeny = useCallback(async () => {
    setResponding(true);
    setUnconfirmed(false);
    try {
      const delivered = await window.claude.session.respondToPermission(requestId, {
        decision: { behavior: 'deny' },
      });
      if (delivered === false) {
        setResponding(false);
        if (onFailed) onFailed();
        return;
      }
      if (onResponded) onResponded();
    } catch {
      setResponding(false);
      // Same as Submit: unanswered, not expired.
      setUnconfirmed(true);
    }
  }, [requestId, onResponded, onFailed]);

  // Total flat list of all options across questions (for keyboard nav). The
  // synthetic Other row is a real stop in the list, after each question's own
  // options, so arrow keys reach it like any other choice.
  const allOptions = questions.flatMap((q, qi) => [
    ...q.options.map(o => ({ q, qi, o })),
    { q, qi, o: { label: OTHER, description: OTHER_DESCRIPTION } },
  ]);
  const optionCount = allOptions.length;

  // Keyboard: Arrow Up/Down cycles options, Enter toggles selection, Ctrl+Enter submits.
  // Off while this card's chat is not the one on screen (state/card-keys-context.ts).
  const keysLive = useCardKeysLive();
  const popupOpen = usePopupOpen();
  useEffect(() => {
    if (responding || !keysLive) return;
    const handler = (e: KeyboardEvent) => {
      // An Enter InputBar already sent as a message is not an answer here.
      if (e.defaultPrevented) return;
      if (isTypingTarget(e.target as Element)) return;
      // WHY (Destin, approved in chat 2026-10-12): with a popup open, its keys are its own —
      // Enter on an empty spot in the popup answered this card behind it, and a digit could too.
      if (popupOpen()) return;

      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        setFocusedOption(prev =>
          e.key === 'ArrowDown' ? (prev + 1) % optionCount : (prev - 1 + optionCount) % optionCount
        );
      } else if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        // Select the focused option
        if (optionCount > 0) {
          const { q, qi, o } = allOptions[focusedOption];
          handleSelect(keyFor(q.question, qi), o.label, q.multiSelect);
        }
      } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        // Ctrl/Cmd+Enter to submit
        e.preventDefault();
        handleSubmit();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [responding, keysLive, focusedOption, optionCount, allOptions, handleSelect, handleSubmit, popupOpen]);

  const pad = fingerSized() ? 'py-2' : 'py-1.5';
  let flatIdx = 0; // Running index across all questions' options for keyboard focus

  if (compact) {
    // The buddy's small window: the same answers through a smaller drawing (AskQuestionCompact.tsx says why).
    return (
      <AskQuestionCompact
        questions={questions} keyFor={keyFor} answers={answers} text={text} setText={setText} textRefs={textRefs}
        responding={responding} unconfirmed={unconfirmed} focusedOption={focusedOption} allAnswered={allAnswered}
        onSelect={handleSelect} onSubmit={handleSubmit} onDeny={handleDeny}
      />
    );
  }

  return (
    <div className="border-t border-edge px-3 py-2 space-y-3">
      {questions.map((q, qi) => (
        <div key={qi}>
          <div className="text-xs font-medium text-fg-2 mb-1">
            {q.header && <span className="text-fg-muted mr-1">{/[?:]$/.test(q.header) ? q.header : `${q.header}:`}</span>}
            {q.question}
          </div>
          <div className="space-y-1">
            {[...q.options, { label: OTHER, description: OTHER_DESCRIPTION }].map((opt, oi) => {
              const idx = flatIdx++;
              const selected = answers[keyFor(q.question, qi)]?.has(opt.label) ?? false;
              const focused = idx === focusedOption;
              const isOther = opt.label === OTHER;
              return (
                <button
                  key={oi}
                  aria-label={isOther ? `${OTHER_LABEL} — ${OTHER_DESCRIPTION}` : undefined}
                  disabled={responding}
                  onClick={() => handleSelect(keyFor(q.question, qi), opt.label, q.multiSelect)}
                  // P-18: one row shape for both states — a visible dim border
                  // when unselected, the accent border when selected — so rows
                  // don't jump between "flat" and "outlined" as the user picks.
                  className={`w-full text-left px-2.5 ${pad} rounded-md border text-xs transition-colors
                    ${selected
                      ? 'bg-accent/15 border-accent text-fg'
                      : 'bg-inset/40 border-edge-dim hover:bg-inset/70 text-fg-dim'}
                    ${focused ? 'ring-1 ring-white/30' : ''}
                    disabled:opacity-50`}
                >
                  <div className="flex items-center gap-2">
                    {/* Selection indicator. P-18: the two shapes are written out in
                        full — Tailwind only generates classes it can read verbatim,
                        so a computed `rounded-${...}` never produced any styling. */}
                    <span className={`w-3 h-3 shrink-0 border ${q.multiSelect ? 'rounded-sm' : 'rounded-full'}
                      ${selected ? 'bg-accent border-accent' : 'border-edge'}`}
                    />
                    <span className="font-medium">{isOther ? OTHER_LABEL : opt.label}</span>
                  </div>
                  {opt.description && (
                    <div className="text-fg-muted ml-5 mt-0.5">{opt.description}</div>
                  )}
                </button>
              );
            })}
            {/* One box per question. Its role follows the selection (see
                textPlaceholder): the answer itself when Other is picked, an
                optional steering note otherwise. Ctrl/Cmd+Enter submits from
                inside the box, matching the card-wide shortcut — the window
                handler skips typing targets, so the box handles it itself. */}
            <Textarea
              ref={(el) => { textRefs.current[keyFor(q.question, qi)] = el; }}
              size="sm"
              rows={1}
              disabled={responding}
              value={text[keyFor(q.question, qi)] ?? ''}
              placeholder={textPlaceholder(answers[keyFor(q.question, qi)])}
              aria-label={textPlaceholder(answers[keyFor(q.question, qi)])}
              onChange={(e) => {
                const value = e.target.value;
                setText(prev => ({ ...prev, [keyFor(q.question, qi)]: value }));
                // Grow with the text instead of scrolling inside a one-line box.
                e.target.style.height = 'auto';
                e.target.style.height = `${e.target.scrollHeight}px`;
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); handleSubmit(); }
              }}
              // Full row width, like the choices above it — a short box reads as an afterthought.
              className="mt-1 w-full text-xs"
            />
          </div>
        </div>
      ))}
      {/* Submit + Deny buttons.

          Unlike the permission triad above (which keeps its status colors), this
          pair DOES go through ui/Button — Destin's call, spec §11.8 B. Two things
          the migration deliberately drops:
            - Submit hand-rolled its own disabled look (bg-inset/50 + bg-accent/70)
              on top of a real `disabled` prop. The primitive's disabled:opacity-50
              replaces that branch, and the enabled state goes to full accent.
            - Dismiss had a grey→red hover as a bespoke "this rejects" signal.
              Dismissing a question isn't destructive — nothing is lost, Claude
              just doesn't get an answer — so it reads as `ghost`, and position
              plus label already carry "this is the negative option". */}
      <div className="flex items-center gap-2 pt-1">
        <Button
          disabled={!allAnswered || responding}
          onClick={handleSubmit}
          className={pad}
        >
          Submit
        </Button>
        <Button variant="ghost" disabled={responding} onClick={handleDeny} className={pad}>
          Dismiss
        </Button>
      </div>
      {unconfirmed && (
        <p role="alert" className="text-3xs text-fg-muted leading-relaxed">
          YouCoded couldn&apos;t confirm your answer reached the session. If this is still waiting for you, answer again.
        </p>
      )}
    </div>
  );
}
