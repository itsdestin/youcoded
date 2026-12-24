import React, { useState } from 'react';
import { Button, Textarea, Tooltip } from './ui';
import { OTHER, OTHER_LABEL, OTHER_DESCRIPTION, textPlaceholder, type AskQuestion } from './ask-question-normalize';
import { UnconfirmedNote } from './tool-card/use-permission-respond';
import { keepTypedTextOnEsc } from '../utils/is-typing-target';

/**
 * The question card for the buddy's small window, where a single prompt must not need scrolling. State and
 * the answer sent are the full card's own (AskUserQuestionCard passes them in); only the drawing differs,
 * so buddy and main window cannot send different answers.
 */
export function AskQuestionCompact({
  questions, keyFor, answers, text, setText, textRefs, responding, unconfirmed, focusedOption, allAnswered, page: qi, onPage, asker, count,
  onSelect, onSubmit, onDeny, onFocusOption,
}: {
  questions: AskQuestion[];
  keyFor: (question: string, index: number) => string;
  answers: Record<string, Set<string>>;
  text: Record<string, string>;
  setText: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  textRefs: React.MutableRefObject<Record<string, HTMLTextAreaElement | null>>;
  responding: boolean;
  unconfirmed: boolean;
  focusedOption: number;
  allAnswered: boolean;
  page: number;
  onPage: (page: number) => void;
  asker?: string;
  /** "1 of 3", when other requests wait behind it. */
  count?: string;
  onSelect: (key: string, label: string, multiSelect: boolean) => void;
  onSubmit: () => void;
  onDeny: () => void;
  onFocusOption: (index: number) => void;
}) {
  const [noteOpen, setNoteOpen] = useState<Record<string, boolean>>({});
  // One question at a time, choices as wrapping chips (explanation in the tooltip), note box hidden behind
  // "+ Note" (Other opens it, since there the text IS the answer).
  const q = questions[qi];
  const key = keyFor(q.question, qi);
  const sel = answers[key];
  const last = qi === questions.length - 1;
  const thisAnswered = sel?.has(OTHER) || !sel?.size ? !!(text[key] ?? '').trim() : true;
  const showNote = !!noteOpen[key] || !!sel?.has(OTHER);
  return (
    <div data-ask-card className="question-compact space-y-1.5">
      <div className="text-xs font-medium text-fg-2">
        {questions.length > 1 && <span className="text-fg-muted mr-1">{qi + 1}/{questions.length}</span>}
        {q.question}
        {(asker || count) && <span className="block font-normal text-fg-muted">{[asker && `${asker} is asking.`, count && `Request ${count}.`].filter(Boolean).join(' ')}</span>}
      </div>
      <div className="flex flex-wrap gap-1">
        {[...q.options, { label: OTHER, description: OTHER_DESCRIPTION }].map((opt, oi) => {
          const selected = sel?.has(opt.label) ?? false;
          const isOther = opt.label === OTHER;
          const chip = (
              <button
                disabled={responding}
                data-ask-option={oi}
                onFocus={() => onFocusOption(oi)}
                aria-label={isOther ? `${OTHER_LABEL} — ${OTHER_DESCRIPTION}` : undefined}
                onClick={() => {
                  onSelect(key, opt.label, q.multiSelect);
                  // A single answer picked on a question that is not the last moves on by itself.
                  if (!q.multiSelect && !isOther && !last && !selected) setTimeout(() => onPage(qi + 1), 160);
                }}
                className={`px-2 py-0.5 rounded-full border text-xs transition-colors
                  ${selected ? 'bg-accent/15 border-accent text-fg' : 'bg-inset/40 border-edge-dim hover:bg-inset/70 text-fg-dim'}
                  ${oi === focusedOption ? 'ring-1 ring-white/30' : ''} disabled:opacity-50`}
              >
                {isOther ? OTHER_LABEL : opt.label}
              </button>
          );
          return opt.description
            ? <Tooltip key={oi} text={opt.description}>{chip}</Tooltip>
            : <React.Fragment key={oi}>{chip}</React.Fragment>;
        })}
      </div>
      {showNote ? (
        <Textarea
          ref={(el) => { textRefs.current[key] = el; }}
          size="sm"
          rows={1}
          disabled={responding}
          value={text[key] ?? ''}
          placeholder={textPlaceholder(sel)}
          aria-label={textPlaceholder(sel)}
          onChange={(e) => {
            const value = e.target.value;
            setText(prev => ({ ...prev, [key]: value }));
            e.target.style.height = 'auto';
            e.target.style.height = `${e.target.scrollHeight}px`;
          }}
          onKeyDown={(e) => { keepTypedTextOnEsc(e); if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); onSubmit(); } }}
          className="w-full text-xs"
        />
      ) : (
        <button
          type="button"
          className="text-2xs text-fg-muted hover:text-fg-2"
          onClick={() => { setNoteOpen(prev => ({ ...prev, [key]: true })); requestAnimationFrame(() => textRefs.current[key]?.focus()); }}
        >
          + Note
        </button>
      )}
      <div className="flex items-center gap-1.5">
        {qi > 0 && <Button size="sm" variant="ghost" disabled={responding} onClick={() => onPage(qi - 1)}>Back</Button>}
        {last
          ? <Button size="sm" disabled={!allAnswered || responding} onClick={onSubmit}>Send</Button>
          : <Button size="sm" disabled={!thisAnswered || responding} onClick={() => onPage(qi + 1)}>Next</Button>}
        <Button size="sm" variant="ghost" disabled={responding} onClick={onDeny}>Dismiss</Button>
      </div>
      {unconfirmed && <UnconfirmedNote />}
    </div>
  );
}
