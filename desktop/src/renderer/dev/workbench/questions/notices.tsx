// Three looks for a notice, each over the same seven cases in a narrow popup and a wide banner.
import { useState, type ReactNode } from 'react';
import { Button, FoldRow, SectionLabel } from '../../../components/ui';
import { ChevronDown } from '../../../components/ui/ChevronDown';
import { PopupSurface } from '../templates/frames';

export type NoticeLook = 'tinted' | 'details-button' | 'plain-card';
type Tone = 'info' | 'warning' | 'danger';
interface Case { tone: Tone; text: string; main?: string; other?: string; details?: string }

const CASES: Case[] = [
  { tone: 'info', text: 'Your backup finished.' },
  { tone: 'warning', text: 'This folder has moved.', main: 'Choose folder' },
  { tone: 'info', text: 'YouCoded 1.4 is ready to install.', main: 'Install update', other: 'Not now' },
  { tone: 'info', text: 'Sync is paused while you are on a mobile hotspot. It starts again when you leave it.' },
  { tone: 'danger', text: 'Your calendar couldn’t be loaded because the server didn’t answer.', main: 'Try again' },
  { tone: 'warning', text: 'Three conversations are too big to sync, so they stay on this computer. You can still open and search them here, but they won’t show on your paired devices until you make them shorter.', main: 'Show conversations', other: 'Not now' },
  { tone: 'danger', text: 'The backup didn’t finish. Your last backup is still safe.', main: 'Try again', details: 'connect ETIMEDOUT 203.0.113.7:587' },
];

const TINT: Record<Tone, string> = {
  info: 'bg-accent/10 border-accent/25',
  warning: 'bg-amber-500/10 border-amber-500/25',
  danger: 'bg-destructive/10 border-destructive/50',
};
const MARK: Record<Tone, string> = {
  info: 'bg-accent/15 border-accent/30',
  warning: 'bg-amber-500/25 border-amber-500/50',
  danger: 'bg-destructive/20 border-destructive/50',
};

export function Mark({ tone }: { tone: Tone }) {
  return (
    <span aria-hidden="true" className={`shrink-0 inline-flex w-4 h-4 items-center justify-center rounded-full border text-3xs font-semibold leading-none text-fg ${MARK[tone]}`}>
      {tone === 'info' ? 'i' : '!'}
    </span>
  );
}

/** The rule every look keeps: one line when all of it fits, else buttons under the words, across a narrow box or at the
 *  right of a wide one. */
function Line({ words, buttons }: { words: ReactNode; buttons?: ReactNode }) {
  return (
    <div className="@container">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="w-max min-w-0 grow-9999 text-xs text-fg-2">{words}</div>
        {buttons && <div className={BUTTONS} data-parts-agree="choices">{buttons}</div>}
      </div>
    </div>
  );
}

const BUTTONS = 'flex flex-wrap-reverse justify-end grow gap-2 *:grow @md:*:grow-0';

const Raw = ({ children }: { children: ReactNode }) => <p className="mt-2 text-2xs text-fg-2 font-mono break-all">{children}</p>;

function Notice({ look, tone, text, main, other, details }: Case & { look: NoticeLook }) {
  const [open, setOpen] = useState(false);
  const buttons = main && <>{other && <Button size="sm" variant="secondary">{other}</Button>}<Button size="sm">{main}</Button></>;
  if (look === 'plain-card') {
    const words = <><Mark tone={tone} /><span className="flex-1 min-w-0">{text}</span></>;
    return (
      <div className="rounded-lg p-3 border bg-panel border-edge-card">
        <Line buttons={buttons} words={details
          ? <button type="button" aria-expanded={open} aria-label={`${text} Details`} onClick={() => setOpen(!open)} className="w-full flex items-start gap-2 text-left hover:text-fg">{words}<ChevronDown className={`w-3 h-3 mt-0.5 shrink-0 text-fg-muted transition-transform ${open ? 'rotate-180' : ''}`} strokeWidth={2.5} /></button>
          : <span className="flex items-start gap-2">{words}</span>} />
        {open && <Raw>{details}</Raw>}
      </div>
    );
  }
  if (look === 'details-button') {
    const [first, ...rest] = text.split(/(?<=\.) /);
    return (
      <div className={`rounded-lg p-3 border ${TINT[tone]}`}>
        <Line words={<><span className="font-medium text-fg">{first}</span>{rest.length > 0 && ` ${rest.join(' ')}`}</>} buttons={details ? <><Button size="sm" variant="secondary" aria-expanded={open} onClick={() => setOpen(!open)}>Details</Button>{buttons}</> : buttons} />
        {open && <Raw>{details}</Raw>}
      </div>
    );
  }
  return (
    <div className={`rounded-lg p-3 border ${TINT[tone]}`}>
      <Line words={text} buttons={details ? undefined : buttons} />
      {details && <>
        <FoldRow className="mt-2" title="Details"><Raw>{details}</Raw></FoldRow>
        <div className="mt-2 @container"><div className={BUTTONS}>{buttons}</div></div>
      </>}
    </div>
  );
}

const list = (look: NoticeLook) => CASES.map((c) => <Notice key={c.text} look={look} {...c} />);

export function NoticeLooks({ look }: { look: NoticeLook }) {
  return (
    <>
      <PopupSurface><section><SectionLabel className="mb-2">In a popup</SectionLabel><div className="space-y-2">{list(look)}</div></section></PopupSurface>
      <section className="max-sm:hidden grow basis-0 min-w-0 pt-4"><SectionLabel className="mb-2">Across a screen</SectionLabel><div className="space-y-2">{list(look)}</div></section>
    </>
  );
}
