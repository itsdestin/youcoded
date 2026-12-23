// Shared pieces of the proposed chat cards. Corners nest: the card's corner is its contents' corner plus the gap.
import type { CSSProperties, ReactNode } from 'react';
import hljs from 'highlight.js/lib/common';
import { ChevronIcon } from '../../../components/Icons';

const PATHS = {
  terminal: 'M4 6h16v12H4zM7.5 10l2.5 2-2.5 2M12.5 14.5h4',
  file: 'M7 3.5h6.5L18 8v12.5H7zM13.5 3.5V8H18',
  pencil: 'M4.5 19.5l1-4L16 5l3 3L8.5 18.5zM14 7l3 3',
  search: 'M10.5 17a6.5 6.5 0 100-13 6.5 6.5 0 000 13zM15.5 15.5L20 20',
  question: 'M12 20.5a8.5 8.5 0 100-17 8.5 8.5 0 000 17zM9.7 9.6a2.4 2.4 0 114 1.9c-.9.7-1.7 1.2-1.7 2.3M12 16.4v.1',
  copy: 'M9 9h10v10H9zM5 15V5h10',
  folder: 'M3.5 6.5h6l2 2h9v10h-17z',
  palette: 'M12 3.5a8.5 8.5 0 100 17c1.4 0 1.8-1 1.4-2-.5-1.3.3-2.5 1.8-2.5h2.3a3 3 0 003-3c0-5.2-3.8-9.5-8.5-9.5zM8 11v.1M11 7.8v.1M15 8.6v.1',
  person: 'M12 12a4 4 0 100-8 4 4 0 000 8zM4.5 20c.8-3.6 3.8-5.5 7.5-5.5s6.7 1.9 7.5 5.5',
  back: 'M14.5 6l-6 6 6 6',
  next: 'M9.5 6l6 6-6 6',
  thought: 'M9.5 19.5h5M10.5 16.5h3M9 14.5a5.5 5.5 0 116 0v2H9z',
  list: 'M9 7h10M9 12h10M9 17h10M5 7v.1M5 12v.1M5 17v.1',
  history: 'M4.5 12a7.5 7.5 0 107.5-7.5A7.5 7.5 0 005.5 8M5 4.5V8.5h4M12 8v4.3l2.8 1.7',
  warning: 'M12 4.5l8.5 15h-17zM12 10.5v4M12 17v.1',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  cross: 'M7 7l10 10M17 7L7 17',
};
export type Glyph = keyof typeof PATHS;
export const Icon = ({ name, className = 'w-4 h-4' }: { name: Glyph; className?: string }) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={`shrink-0 ${className}`} aria-hidden="true"><path d={PATHS[name]} /></svg>
);

const GAP = 10;
const OUTER = `calc(var(--radius-control) + ${GAP}px)`;
export const Bubble = ({ children, width = 470, behind = 0, fit }: { children: ReactNode; width?: number; behind?: number; fit?: boolean }) => (
  <div className="in-view flex justify-start px-4 py-1">
    <div className="relative max-w-[94%]" style={{ width: fit ? 'fit-content' : width, marginBottom: behind * 7 }}>
      {Array.from({ length: behind }, (_, i) => (
        <div key={i} aria-hidden="true" className="absolute bg-panel border border-edge-strong" style={{ left: 12 * (i + 1), right: 12 * (i + 1), bottom: -7 * (i + 1), height: 40, borderRadius: OUTER, opacity: 0.95 - i * 0.2 }} />
      )).reverse()}
      <div className="assistant-bubble relative bg-inset" style={{ maxWidth: 'none', padding: GAP, borderRadius: OUTER, borderBottomLeftRadius: behind ? OUTER : 6 }}>{children}</div>
    </div>
  </div>
);
/** A long title asks for its own width, so on a phone the buttons wrap below it instead of squeezing it. */
export const Head = ({ icon, title, aside, actions }: { icon: Glyph; title: string; aside?: ReactNode; actions?: ReactNode }) => (
  <div className={`flex flex-wrap items-center gap-2 pl-1.5 pb-2.5 ${actions ? '' : 'pr-1.5 pt-0.5'}`}>
    <div className="flex items-start gap-2 min-w-0 flex-1" style={{ flexBasis: title.length > 40 ? 250 : 0 }}><Icon name={icon} className="w-[17px] h-[17px] mt-[1.5px] text-accent" /><p className="min-w-0 flex-1 text-sm font-semibold text-fg">{title}</p></div>
    {(aside || actions) && <div className="ml-auto flex items-center gap-2">{aside && <span className="text-xs text-fg-dim tabular-nums whitespace-nowrap">{aside}</span>}{actions}</div>}
  </div>
);

export const Code = ({ text, lang }: { text: string; lang: string }) => <code className="hljs" style={{ background: 'none', padding: 0 }} dangerouslySetInnerHTML={{ __html: hljs.highlight(text, { language: lang }).value }} />;
export const WELL = 'rounded-control bg-canvas overflow-hidden text-[12.5px] leading-[1.6]';
export const Command = ({ text }: { text: string }) => (
  <div className={`${WELL} flex items-center gap-2 px-3 py-2`}><span className="font-mono text-fg-muted select-none">$</span><pre className="yc-code flex-1 min-w-0 font-mono whitespace-pre-wrap break-words text-fg"><Code text={text} lang="bash" /></pre><Icon name="copy" className="w-3.5 h-3.5 text-fg-muted" /></div>
);
export const Count = ({ add, del }: { add: number; del: number }) => <span className="tabular-nums text-xs text-fg-dim whitespace-nowrap">+{add} −{del}</span>;
export type Line = [kind: ' ' | '+' | '-', n: number, text: string];
const TINT = { ' ': '', '+': 'bg-green-500/15', '-': 'bg-red-500/15' };
export const Change = ({ file, where, lines }: { file: string; where: string; lines: Line[] }) => (
  <div className={WELL}>
    <div className="flex items-center gap-2 px-3 pt-2 pb-1 text-xs"><span className="font-semibold text-fg">{file}</span><span className="text-fg-muted truncate">{where}</span><span className="ml-auto"><Count add={lines.filter((l) => l[0] === '+').length} del={lines.filter((l) => l[0] === '-').length} /></span></div>
    <div className="pb-1.5 font-mono">{lines.map(([k, n, t], i) => (
      <div key={i} className={`flex ${TINT[k]}`}><span className="w-9 shrink-0 text-right pr-2 text-fg-muted select-none tabular-nums">{n}</span><span className="w-4 shrink-0 text-fg-dim select-none">{k === '-' ? '−' : k}</span><pre className="yc-code min-w-0 whitespace-pre-wrap text-fg"><Code text={t} lang="xml" /></pre></div>
    ))}</div>
  </div>
);
export const Output = ({ text }: { text: string }) => <pre className={`${WELL} px-3 py-2 font-mono text-fg-2 whitespace-pre-wrap`}>{text}</pre>;

/** Status hues leaned a little toward the theme's accent. */
const HUE = { yes: '#1f7d47', no: '#b93445', always: '#2b66c4' };
/** Brighter than HUE: a tint of the darker ones disappears on a near-black theme. */
const TINT_HUE = { yes: '#2aa561', no: '#d04455', always: '#4285e8' };
export type Tone = keyof typeof HUE;
const lean = (t: Tone) => `color-mix(in oklab, ${HUE[t]} 92%, var(--accent))`;
export const toneStyle = (t: Tone, solid: boolean): CSSProperties => solid
  ? { background: lean(t), color: '#fff', borderColor: 'transparent' }
  : { background: `color-mix(in srgb, ${TINT_HUE[t]} 32%, var(--canvas))`, borderColor: `color-mix(in srgb, ${TINT_HUE[t]} 70%, transparent)`, color: 'var(--fg)' };
const BTN = 'h-8 px-3.5 shrink-0 rounded-control border text-[13px] font-medium inline-flex items-center justify-center gap-1.5 whitespace-nowrap';
export const StatusButton = ({ tone, solid, menu, wide, grow, children }: { tone: Tone; solid: boolean; menu?: boolean; wide?: boolean; grow?: boolean; children: ReactNode }) => (
  <button type="button" className={`${BTN} ${wide ? 'min-w-[64px]' : ''} ${grow ? 'flex-1' : ''}`} style={toneStyle(tone, solid)}>{children}{menu && <ChevronIcon className="w-3 h-3" />}</button>
);
export const Main = ({ grow, children }: { grow?: boolean; children: ReactNode }) => <button type="button" className={`${BTN} ${grow ? 'flex-1' : ''} border-transparent bg-accent text-on-accent`}>{children}</button>;
export const Quiet = ({ grow, children }: { grow?: boolean; children: ReactNode }) => <button type="button" className={`${BTN} ${grow ? 'flex-1' : ''} border-edge-strong text-fg-2`}>{children}</button>;
export const Field = ({ children }: { children: ReactNode }) => <span className="h-8 flex-1 min-w-0 rounded-control bg-canvas px-3 text-[13px] text-fg-muted flex items-center whitespace-nowrap overflow-hidden">{children}</span>;
export const Foot = ({ children }: { children: ReactNode }) => <div className="flex items-center gap-2 pt-2.5">{children}</div>;
export const Gap = () => <span className="flex-1" />;
export const Chevron = ({ open }: { open?: boolean }) => <ChevronIcon className="w-3 h-3 text-fg-muted" expanded={open} />;
