// The question form: one question a page, with Back, a box for the person's own words, the count and Next on one line.
import { useState, useEffect, useRef, useCallback, useMemo, type ReactNode } from 'react';
import { ToolCallState } from '../../../shared/types';
import { Button, CheckboxMark, CloseButton, Pill, Textarea } from '../ui';
import { AskFrame } from '../ask-card/AskCard';
import { BackIcon } from '../Icons';
import { isTypingTarget, isInteractiveTarget, keepTypedTextOnEsc } from '../../utils/is-typing-target';
import { useCardKeysLive } from '../../state/card-keys-context';
import { usePopupOpen } from '../../hooks/use-esc-close';
import { useAskQueuePlace } from '../ask-card/queue-context';
import { normalizeQuestions, OWN_WORDS } from '../ask-question-normalize';
import { usePermissionRespond, UnconfirmedNote } from './use-permission-respond';

// The answers go back through `updatedInput`. Words typed with nothing picked ARE the answer; typed beside a single
// pick they ride along as a note; with several picks allowed they join the list.

/** A suggestion is only ever one the question itself marks. */
const RECOMMENDED = /\s*\(recommended\)/i;

export function AskUserQuestionCard({ tool, requestId, asker, onResponded, onFailed, host }: {
  tool: ToolCallState;
  requestId: string;
  onResponded?: () => void;
  onFailed?: () => void;
  /** A specialist's own question names it. */
  asker?: string;
  /** On the Inbox (ToolAskCard's AskHost): its own route and parts, the Inbox's heading, Skip only when asked for,
   *  and no option highlighted until the person moves to one. */
  host?: { answer: (decision: object) => Promise<unknown>; aside: ReactNode; above: ReactNode; skip?: boolean };
}) {
  const send = useCallback((decision: object) => (host ? host.answer(decision) : window.claude.session.respondToPermission(requestId, decision)), [host, requestId]);
  const none = host ? -1 : 0;
  // Fix: render (and echo back) the NORMALIZED questions, never the raw input —
  // see normalizeQuestions. Memoized so the array identity is stable for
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
  const cardRef = useRef<HTMLDivElement>(null);
  const place = useAskQueuePlace();
  const [page, setPage] = useState(0);
  const at = Math.min(page, questions.length - 1);
  const { responding, failure, respond } = usePermissionRespond(onResponded, onFailed);
  const unconfirmed = failure !== null;
  const [focusedOption, setFocusedOption] = useState(none);

  const answered = (qi: number) => {
    const key = keyFor(questions[qi].question, qi);
    const sel = answers[key];
    return !!sel?.size || !!(text[key] ?? '').trim();
  };
  const allAnswered = questions.every((_q, qi) => answered(qi));

  const handleSelect = useCallback((key: string, label: string, multiSelect: boolean) => {
    setAnswers(prev => {
      const current = prev[key] || new Set<string>();
      const next = new Set(current);
      if (multiSelect) {
        // Toggle for multi-select
        if (next.has(label)) next.delete(label);
        else next.add(label);
      } else {
        // A second press takes the pick back, so the typed words can stand alone.
        const had = next.has(label);
        next.clear();
        if (!had) next.add(label);
      }
      return { ...prev, [key]: next };
    });
  }, []);

  const handleSubmit = useCallback(async () => {
    if (!allAnswered || responding) return;
    // Question text → "Label" or "Label1, Label2".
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
      const labels = Array.from(sel);
      const apart = sendApart ? { picked: [...labels], ...(typed ? { typed } : {}) } : {};
      const own = labels.length === 0 || q.multiSelect;
      if (own && typed) labels.push(typed);
      answersObj[q.question] = labels.join(', ');
      orderedAnswers.push({ answer: labels.join(', '), ...(!own && typed ? { note: typed } : {}), ...apart });
      if (!own && typed) {
        notesObj[q.question] = typed;
        annotationsObj[q.question] = { notes: typed };
      }
    }
    const hasNotes = Object.keys(notesObj).length > 0;
    await respond(() => send({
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
  }, [allAnswered, responding, questions, answers, text, requestId, isNative, respond, send]);

  const handleDeny = useCallback(async () => {
    await respond(() => send({ decision: { behavior: 'deny' } }));
  }, [respond, send]);

  const q = questions[at];
  const key = keyFor(q.question, at);
  const last = at === questions.length - 1;
  const turned = useRef(false);
  const goTo = (next: number) => { turned.current = true; setPage(next); setFocusedOption(none); };
  // The control that turned the page can be gone or disabled on the new one, which would drop a keyboard's place.
  useEffect(() => {
    if (turned.current) cardRef.current?.querySelector<HTMLElement>('[data-ask-option="0"]')?.focus();
    turned.current = false;
  }, [at]);
  const next = () => { if (last) void handleSubmit(); else if (answered(at)) goTo(at + 1); };
  // Only the page on show: a key must never answer a question that is not drawn.
  const shown = q.options.map((o) => o.label);
  const optionCount = shown.length;
  const act = useRef({ next, shown });
  act.current = { next, shown };

  // Keyboard: Arrow Up/Down cycles options, Enter picks, Ctrl+Enter goes on.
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
      // The Inbox is itself on the Escape stack, so only what is above it counts there.
      if (popupOpen(host ? { aboveScreen: true } : undefined)) return;

      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        const to = e.key === 'ArrowDown' ? (focusedOption + 1) % optionCount : (Math.max(focusedOption, 0) - 1 + optionCount) % optionCount;
        setFocusedOption(to);
        // Focus goes along with the highlight, as on a permission card: the message box takes an Enter that reaches
        // the page, so only a focused option hears it. Another card's focused option is left to that card.
        const held = document.activeElement as HTMLElement | null;
        const onOption = held?.dataset.askOption !== undefined;
        const card = cardRef.current ?? (onOption ? held!.closest('[data-ask-card]') : null);
        if (onOption && !card?.contains(held)) return;
        const target = card?.querySelector<HTMLElement>(`[data-ask-option="${to}"]`);
        target?.focus();
      } else if (e.key === 'Enter' && (e.repeat || performance.now() < place.readyAt)) {
        // Pressed for the card this one replaced.
        e.preventDefault();
      } else if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
        // A focused button or option gets its own Enter.
        if (isInteractiveTarget(e.target as Element)) return;
        e.preventDefault();
        const label = act.current.shown[focusedOption];
        if (label !== undefined) handleSelect(key, label, q.multiSelect);
      } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        act.current.next();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [responding, keysLive, focusedOption, optionCount, key, q.multiSelect, handleSelect, popupOpen, place, host]);

  const picked = answers[key];
  const skip = <CloseButton size="icon-sm" label="Skip the questions" disabled={responding} onFocus={() => setFocusedOption(-1)} onClick={() => void handleDeny()} />;
  const form = (
    <>
        <div className="ask-panel p-1" role={q.multiSelect ? 'group' : 'radiogroup'} aria-labelledby={`ask-q-${requestId}`}>
          {q.options.map((opt, oi) => {
            const on = picked?.has(opt.label) ?? false;
            const suggested = !!host && RECOMMENDED.test(opt.label);
            return (
              <button
                key={oi} type="button" role={q.multiSelect ? 'checkbox' : 'radio'} aria-checked={on}
                disabled={responding} data-ask-option={oi} data-on={on || undefined}
                data-current={oi === focusedOption || undefined} className="ask-option"
                onClick={() => handleSelect(key, opt.label, q.multiSelect)}
                onFocus={() => setFocusedOption(oi)}
              >
                <span className="h-5 flex items-center">{q.multiSelect ? <CheckboxMark checked={on} /> : <span className="ask-dot" data-on={on || undefined} aria-hidden="true" />}</span>
                {/* A short explanation shares the line; one that does not fit goes under the name. */}
                <span className={`min-w-0 flex flex-wrap items-baseline gap-x-2.5 ${suggested ? 'flex-1' : ''}`}>
                  <span className="font-medium text-fg break-words">{suggested ? opt.label.replace(RECOMMENDED, '') : opt.label}</span>
                  {opt.description && <span className="text-xs leading-snug text-fg-dim break-words">{opt.description}</span>}
                </span>
                {suggested && <span className="h-5 flex items-center"><Pill tone="info">Suggested</Pill></span>}
              </button>
            );
          })}
        </div>
        <div className="ask-form-foot">
          {at > 0 && <Button variant="secondary" size="icon" aria-label="Back" disabled={responding} onClick={() => goTo(at - 1)}><BackIcon className="w-4 h-4" /></Button>}
          <Textarea
            ref={(el) => { textRefs.current[key] = el; }}
            key={key} size="sm" rows={1} className="ask-note" disabled={responding}
            value={text[key] ?? ''} placeholder={OWN_WORDS} aria-label={OWN_WORDS}
            onChange={(e) => {
              const value = e.target.value;
              setText((prev) => ({ ...prev, [key]: value }));
              // Grow with the text instead of scrolling inside a one-line box.
              e.target.style.height = 'auto';
              e.target.style.height = `${e.target.scrollHeight}px`;
            }}
            onKeyDown={(e) => {
              keepTypedTextOnEsc(e);
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); next(); }
            }}
          />
          {questions.length > 1 && <span className="text-xs text-fg-dim tabular-nums whitespace-nowrap">{at + 1} of {questions.length}</span>}
          <Button disabled={responding || !(last ? allAnswered : answered(at))} onClick={next}>{last ? 'Send' : 'Next'}</Button>
        </div>
      {unconfirmed && <div className="px-1.5 pt-2"><UnconfirmedNote /></div>}
    </>
  );
  if (host) {
    return (
      <div ref={cardRef} data-ask-card>
        <AskFrame icon="question" title={<span id={`ask-q-${requestId}`}>{q.question}</span>} why={asker ? `${asker} is asking.` : undefined} aside={<>{place.count}{host.aside}{host.skip && skip}</>}>
          {host.above}
          {form}
        </AskFrame>
      </div>
    );
  }
  return (
    <div ref={cardRef} data-ask-card>
      <div className="flex items-start gap-2 px-1.5 pt-0.5 pb-2.5 select-none">
        <p id={`ask-q-${requestId}`} className="min-w-0 flex-1 text-sm leading-5 font-semibold text-fg break-words">{q.question}{asker && <span className="block pt-1 text-xs leading-snug font-normal text-fg-2">{asker} is asking.</span>}</p>
        {place.count && <span className="text-xs leading-5 text-fg-dim tabular-nums whitespace-nowrap">{place.count}</span>}
        {skip}
      </div>
      {form}
    </div>
  );
}
