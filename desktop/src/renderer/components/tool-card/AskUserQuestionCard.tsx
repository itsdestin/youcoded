// The AskUserQuestion card: pick or type an answer to each question, then Submit or Dismiss.
import { fingerSized } from '../../device';
import { getWatchState } from '../../state/watch-state';
import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { ToolCallState } from '../../../shared/types';
import { Button, Textarea } from '../ui';
import { isTypingTarget } from '../../utils/is-typing-target';
import { useCardKeysLive } from '../../state/card-keys-context';
import { usePopupOpen } from '../../hooks/use-esc-close';
import { useCompactSurface } from '../../state/compact-surface-context';
import { AskQuestionCompact } from '../AskQuestionCompact';
import { normalizeQuestions, OTHER, OTHER_LABEL, OTHER_DESCRIPTION, textPlaceholder } from '../ask-question-normalize';
import { usePermissionRespond, UnconfirmedNote } from './use-permission-respond';

// --- AskUserQuestion UI ---
// Claude Code's AskUserQuestion tool sends 1-4 multiple-choice questions.
// Unlike regular tools (allow/deny), we must collect the user's selections
// and return them via updatedInput.answers so Claude gets the actual answer.

// Each question gets an "Other" row plus one text box: "Explain…" when Other is picked (the text IS the answer,
// required), "Add a note…" when a listed option is (optional steering). The sentinel is an internal selection key
// that never reaches the model.

export function AskUserQuestionCard({ tool, requestId, sessionId, onResponded, onFailed }: {
  tool: ToolCallState;
  requestId: string;
  /** The chat the card is in: a chat another device runs answers through that device (watching deck W-13). */
  sessionId?: string;
  onResponded?: () => void;
  onFailed?: () => void;
}) {
  // Fix: render (and echo back) the NORMALIZED questions, never the raw input —
  // see normalizeQuestions. Memoized so the array identity is stable for
  // the hook deps below.
  const questions = useMemo(() => normalizeQuestions(tool.input), [tool.input]);
  // Antigravity questions are ours end to end like native ones (main/agy/questions.ts), so they answer by position too.
  const isNative = requestId.startsWith('native-') || requestId.startsWith('agy-');
  // WHY: native asks have independent request-local positions; Claude Code's
  // legacy answer map and card state were keyed by question wording. Q22 keeps
  // that CC behavior, including duplicates, without inventing CC transport IDs.
  const keyFor = (question: string, index: number) => isNative ? String(index) : question;
  const [answers, setAnswers] = useState<Record<string, Set<string>>>({});
  const [text, setText] = useState<Record<string, string>>({});
  const textRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});
  const { responding, failure, respond } = usePermissionRespond(onResponded, onFailed);
  const unconfirmed = failure !== null;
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

  // Shaped for usePermissionRespond: true = delivered, false = the card is closed (someone else answered), a throw = unconfirmed.
  const answerWatched = useCallback(async (request: Parameters<typeof window.claude.session.promptAnswer>[1]) => {
    const r = await window.claude.session.promptAnswer(sessionId!, request);
    if (r.status === 'done') return true;
    if (r.reason === 'already-answered' && onFailed) return false;
    throw new Error(r.reason);
  }, [sessionId, onFailed]);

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
    const sendApart = requestId.startsWith('agy-');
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
    // Destin, watching deck W-13: full parity. A question asked in a chat another device runs: the running device builds the answer from ITS OWN copy of the question
    // (a watching device only says which options were picked) and the first answer from any device wins.
    if (sessionId && getWatchState(sessionId)) {
      await respond(() => answerWatched({ kind: 'question', requestId, reply: { kind: 'answers', answers: answersObj, ...(hasNotes ? { notes: notesObj } : {}), ...(isNative && !sendApart ? { orderedAnswers } : {}) } }));
      return;
    }
    await respond(() => window.claude.session.respondToPermission(requestId, {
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
    }));
  }, [allAnswered, responding, questions, answers, text, requestId, sessionId, isNative, respond, answerWatched]);

  const handleDeny = useCallback(async () => {
    if (sessionId && getWatchState(sessionId)) { await respond(() => answerWatched({ kind: 'question', requestId, reply: { kind: 'deny' } })); return; }
    await respond(() => window.claude.session.respondToPermission(requestId, { decision: { behavior: 'deny' } }));
  }, [requestId, sessionId, respond, answerWatched]);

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
      // With a popup open its keys are its own: Enter or a digit must not answer the card behind it.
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
      {/* Submit + Deny. Unlike the permission triad (status colours), this pair goes through ui/Button. Dismissing
          a question isn't destructive (nothing is lost, Claude just gets no answer), so it reads as `ghost`, with
          no red hover. */}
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
      {unconfirmed && <UnconfirmedNote />}
    </div>
  );
}
