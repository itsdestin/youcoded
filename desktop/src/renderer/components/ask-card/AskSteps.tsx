// A long command as numbered plain sentences, with the command itself one press away.
import { useState } from 'react';
import type { CommandStep } from '../../../shared/command-steps';
import { CopyButton } from '../CopyButton';
import { ChevronIcon } from '../Icons';
import { ShellText } from './ShellText';

export function AskSteps({ steps, command }: { steps: ReadonlyArray<CommandStep & { risky: boolean }>; command: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="ask-panel ask-steps py-1.5 text-fg" data-testid="ask-steps">
      <ol className="scroll-mask-y max-h-72 overflow-y-auto" tabIndex={0} aria-label="What this command does">
        {steps.map((s, i) => (
          <li key={i} className="ask-step" data-risky={s.risky || undefined}>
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
