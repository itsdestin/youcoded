// A long command as numbered plain sentences, with the command itself one press away.
import { useLayoutEffect, useRef, useState } from 'react';
import type { CommandStep } from '../../../shared/command-steps';
import { CopyButton } from '../CopyButton';
import { ChevronIcon } from '../Icons';
import { ShellText } from './ShellText';

export function AskSteps({ steps, worst, command }: { steps: ReadonlyArray<CommandStep & { danger: string | null }>; /** The one to have in view first. */ worst?: CommandStep; command: string }) {
  const [open, setOpen] = useState(false);
  const listRef = useRef<HTMLOListElement>(null);
  // The riskiest step, past the fold, is brought into view: nobody should agree to it unseen.
  useLayoutEffect(() => {
    const list = listRef.current;
    const risky = list?.querySelector<HTMLElement>('[data-worst]');
    if (list && risky && risky.offsetTop + risky.offsetHeight > list.clientHeight) list.scrollTop = risky.offsetTop - list.clientHeight / 2;
  }, []);
  return (
    <div className="ask-panel ask-steps py-1.5 text-fg" data-testid="ask-steps">
      <ol ref={listRef} className="relative scroll-mask-y max-h-72 overflow-y-auto" tabIndex={0} aria-label="What this command does">
        {steps.map((s, i) => (
          <li key={i} className="ask-step" data-risky={s.danger !== null || undefined} data-worst={s === worst || undefined}>
            <span className="step-gutter text-fg-muted select-none" aria-hidden="true">{i + 1}</span>
            <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{s.words}</span>
          </li>
        ))}
      </ol>
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="ask-step w-full text-left text-fg-dim hover:text-fg">
        <span className="step-gutter select-none" aria-hidden="true">#</span>
        <span className="inline-flex items-center gap-1.5">{open ? 'Hide the command' : 'Show the command'} <ChevronIcon className="w-3 h-3" expanded={open} /></span>
      </button>
      {open && (
        <div className="relative" data-testid="ask-command">
          <pre className="ask-steps-command scroll-mask-y max-h-40 overflow-y-auto font-mono whitespace-pre-wrap break-words [overflow-wrap:anywhere]" tabIndex={0}><ShellText text={command} /></pre>
          <div className="absolute top-0 right-2"><CopyButton text={command} /></div>
        </div>
      )}
    </div>
  );
}
