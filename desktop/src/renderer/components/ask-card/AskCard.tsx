// The one layout of every card that asks something: title, explanation, a box holding only what is agreed to, buttons.
import { Fragment, type ButtonHTMLAttributes, type ReactNode, type Ref } from 'react';
import { ChevronIcon } from '../Icons';
import { CopyButton } from '../CopyButton';
import { KindIcon, WarnIcon, type Glyph } from './glyphs';

/** `in-view` must be an ancestor of the `bg-inset` element, or the theme's glass draws no blur. */
export function AskBubble({ size, children }: { size?: 'wide' | 'fit'; children: ReactNode }) {
  return (
    <div className="in-view flex justify-start px-4 py-1">
      <div className="ask-bubble assistant-bubble bg-inset" data-size={size}>{children}</div>
    </div>
  );
}

export interface AskFrameProps {
  icon: Glyph;
  title: ReactNode;
  why?: ReactNode;
  /** Red card and warning triangle. */
  danger?: boolean;
  /** Beside the title: "1 of 3", or a small card's buttons. */
  aside?: ReactNode;
  children?: ReactNode;
}

export function AskFrame({ icon, title, why, danger = false, aside, children }: AskFrameProps) {
  const body = (
    <>
      <div className="px-1.5 pt-0.5 pb-2.5 select-none">
        <div className="flex flex-wrap items-start gap-x-2 gap-y-2">
          <span className="h-5 flex items-center">
            {danger ? <WarnIcon className="w-4 h-4 text-fg" /> : <KindIcon name={icon} className="w-4 h-4 text-accent" />}
          </span>
          <p className="min-w-0 flex-1 basis-40 text-sm leading-5 font-semibold text-fg break-words">{title}</p>
          {aside && <div className="ml-auto flex items-center gap-2 text-xs leading-5 text-fg-dim tabular-nums whitespace-nowrap">{aside}</div>}
        </div>
        {why && <div className="pt-1 text-xs leading-snug text-fg-2">{why}</div>}
      </div>
      {children}
    </>
  );
  return danger ? <div className="ask-danger" data-ask-danger>{body}</div> : body;
}

export type AskTone = 'yes' | 'no' | 'always' | 'quiet';

/** WHY not ui/Button: green, red and blue here are status colours, the same in every theme but for a slight lean. */
export function AskButton({ tone, current, menu, inline, className = '', children, ref, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & {
  tone: AskTone; current?: boolean; menu?: boolean; inline?: boolean; ref?: Ref<HTMLButtonElement>;
}) {
  return (
    <button ref={ref} type="button" {...rest} data-tone={tone} data-current={current || undefined} className={`ask-btn ${inline ? 'ask-btn-inline' : ''} ${className}`.trim()}>
      {children}{menu && <ChevronIcon className="w-3 h-3" />}
    </button>
  );
}

/** `lead` is the broader choice on the left; the pair keeps its places whatever else is there. */
export function AskFoot({ lead, children }: { lead?: ReactNode; children: ReactNode }) {
  return <div className="ask-foot">{lead}<div className="ask-foot-pair">{children}</div></div>;
}

/** The box with what is agreed to. Long content scrolls inside it, so the buttons stay in reach. */
export function AskBox({ mono, children }: { mono?: boolean; children: ReactNode }) {
  return (
    <div className="ask-well">
      <div className={`scroll-mask-y max-h-72 overflow-y-auto px-3 py-2 text-fg whitespace-pre-wrap break-words [overflow-wrap:anywhere] ${mono ? 'font-mono' : ''}`} tabIndex={0}>{children}</div>
    </div>
  );
}

export function AskCommand({ command }: { command: string }) {
  return (
    <div className="ask-well relative group" data-testid="ask-command">
      <pre className="scroll-mask-y max-h-72 overflow-y-auto pl-3 pr-10 py-2 font-mono text-fg whitespace-pre-wrap break-words [overflow-wrap:anywhere]" tabIndex={0}>
        <span className="text-fg-muted select-none" aria-hidden="true">$ </span>{command}
      </pre>
      <div className="absolute top-1.5 right-2"><CopyButton text={command} /></div>
    </div>
  );
}

/** Named rows with fading lines between them. */
export function AskFacts({ rows }: { rows: Array<{ name: string; value: ReactNode } | null | false | undefined> }) {
  const shown = rows.filter((r): r is { name: string; value: ReactNode } => !!r);
  // A long name gets a wider column in every row, so the values still line up.
  const nameWidth = shown.some((r) => r.name.split(' ').some((w) => w.length > 8)) ? 'w-24' : 'w-16';
  return (
    <div className="ask-panel py-1">
      <div className="scroll-mask-y max-h-80 overflow-y-auto">
        {shown.map((r, i) => (
          <Fragment key={r.name}>
            {i > 0 && <div className="tapered-rule" />}
            <div className="flex items-baseline gap-3 px-3 py-1.5">
              <span className={`${nameWidth} shrink-0 text-fg-dim break-words`}>{r.name}</span>
              <div className="min-w-0 flex-1 text-fg whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{r.value}</div>
            </div>
          </Fragment>
        ))}
      </div>
    </div>
  );
}
