import { ChevronDown } from './ChevronDown';
import type { MouseEvent, ReactNode } from 'react';

/**
 * A small tinted status label, normal case. Colour lives in the tint; words stay text-fg-2
 * (status colours as text fail pale themes). Not Badge, the neutral record chip.
 */
export type PillTone = 'neutral' | 'info' | 'ok' | 'warning' | 'danger';

const TONE: Record<PillTone, string> = {
  neutral: 'bg-inset border-edge-dim',
  info: 'bg-accent/15 border-accent/30',
  ok: 'bg-green-400/15 border-green-400/30',
  warning: 'bg-amber-500/15 border-amber-500/30',
  danger: 'bg-destructive/15 border-destructive/30',
};

const DOT: Record<PillTone, string> = {
  neutral: 'bg-fg-muted',
  info: 'bg-accent',
  ok: 'bg-green-400',
  warning: 'bg-amber-500',
  danger: 'bg-destructive',
};

/** `dot`: a live status carries its coloured dot. Static: an animation per row costs frames. */
export function Pill({ tone = 'neutral', dot = false, children, className = '' }: { tone?: PillTone; dot?: boolean; children: ReactNode; className?: string }) {
  return (
    <span
      className={`inline-flex items-center shrink-0 rounded-full border ${dot ? 'gap-1 pl-1.5 pr-2' : 'px-2'} py-px text-3xs leading-tight text-fg-2 whitespace-nowrap ${TONE[tone]} ${className}`.trim()}
    >
      {dot && <span aria-hidden="true" className={`w-1.5 h-1.5 rounded-full shrink-0 ${DOT[tone]}`} />}
      {children}
    </span>
  );
}

/** A clickable Pill with a dropdown chevron; the menu is the caller's. */
export function PillButton({ tone = 'neutral', dot = false, open, onClick, children, className = '', 'aria-label': ariaLabel }: {
  tone?: PillTone; dot?: boolean; open: boolean; onClick: (e: MouseEvent<HTMLButtonElement>) => void;
  children: ReactNode; className?: string; 'aria-label'?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-label={ariaLabel}
      className={`inline-flex items-center shrink-0 gap-1 rounded-full border ${dot ? 'pl-1.5' : 'pl-2'} pr-1.5 py-px text-3xs leading-tight text-fg-2 whitespace-nowrap transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${TONE[tone]} ${className}`.trim()}
    >
      {dot && <span aria-hidden="true" className={`w-1.5 h-1.5 rounded-full shrink-0 ${DOT[tone]}`} />}
      {children}
      <ChevronDown className={`w-2.5 h-2.5 shrink-0 text-fg-muted transition-transform ${open ? 'rotate-180' : ''}`} strokeWidth={2.5} />
    </button>
  );
}
