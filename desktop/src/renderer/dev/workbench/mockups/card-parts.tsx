// Shared pieces of the proposed chat cards: one glass surface, a code well, one filled button.
import type { ReactNode } from 'react';
import hljs from 'highlight.js/lib/common';
import { CheckIcon, ChevronIcon, FailIcon } from '../../../components/Icons';

const PATHS = {
  terminal: 'M4 6h16v12H4zM7.5 10l2.5 2-2.5 2M12.5 14.5h4',
  file: 'M7 3.5h6.5L18 8v12.5H7zM13.5 3.5V8H18',
  pencil: 'M4.5 19.5l1-4L16 5l3 3L8.5 18.5zM14 7l3 3',
  search: 'M10.5 17a6.5 6.5 0 100-13 6.5 6.5 0 000 13zM15.5 15.5L20 20',
  question: 'M12 20.5a8.5 8.5 0 100-17 8.5 8.5 0 000 17zM9.7 9.6a2.4 2.4 0 114 1.9c-.9.7-1.7 1.2-1.7 2.3M12 16.4v.1',
  copy: 'M9 9h10v10H9zM5 15V5h10',
  folder: 'M3.5 6.5h6l2 2h9v10h-17z',
};
export type Glyph = keyof typeof PATHS;
export const Icon = ({ name, className = 'w-4 h-4' }: { name: Glyph; className?: string }) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" className={`shrink-0 ${className}`} aria-hidden="true"><path d={PATHS[name]} /></svg>
);

/** One surface: the message bubble itself is the card. */
export const Surface = ({ children, className = '' }: { children: ReactNode; className?: string }) => (
  <div className="in-view flex justify-start px-4 py-1">
    <div className={`assistant-bubble bg-inset overflow-hidden ${className || 'w-[580px] max-w-[92%]'}`} style={{ borderRadius: 20, borderBottomLeftRadius: 6, ...(className ? {} : { padding: 0 }) }}>{children}</div>
  </div>
);

export const Head = ({ icon, title, sub, aside }: { icon: Glyph; title: ReactNode; sub?: ReactNode; aside?: ReactNode }) => (
  <div className="flex items-start gap-3 px-4 pt-4 pb-3">
    <span className="w-9 h-9 shrink-0 rounded-[11px] bg-accent/15 text-accent flex items-center justify-center"><Icon name={icon} className="w-[18px] h-[18px]" /></span>
    <div className="min-w-0 flex-1 self-center">
      <p className="text-[15px] leading-snug font-semibold text-fg">{title}</p>
      {sub && <p className="text-xs leading-snug text-fg-dim mt-0.5">{sub}</p>}
    </div>
    {aside && <span className="text-xs text-fg-dim self-center">{aside}</span>}
  </div>
);

const Code = ({ text, lang }: { text: string; lang: string }) => (
  <code className="hljs" style={{ background: 'none', padding: 0 }} dangerouslySetInnerHTML={{ __html: hljs.highlight(text, { language: lang }).value }} />
);
const WELL = 'mx-3 rounded-xl bg-canvas overflow-hidden text-[13px] leading-[1.65]';

export const Command = ({ text }: { text: string }) => (
  <div className={`${WELL} flex items-start gap-2.5 px-3.5 py-2.5`}>
    <span className="font-mono text-accent select-none">$</span>
    <pre className="yc-code flex-1 min-w-0 font-mono whitespace-pre-wrap break-words text-fg"><Code text={text} lang="bash" /></pre>
    <Icon name="copy" className="w-3.5 h-3.5 mt-1 text-fg-muted" />
  </div>
);

export const Count = ({ add, del }: { add: number; del: number }) => <span className="tabular-nums text-xs text-fg-dim whitespace-nowrap">+{add} −{del}</span>;

export type Line = [kind: ' ' | '+' | '-', n: number, text: string];
const TINT = { ' ': '', '+': 'bg-green-500/15', '-': 'bg-red-500/15' };
export const Change = ({ file, where, lines, lang = 'xml' }: { file: string; where: string; lines: Line[]; lang?: string }) => (
  <div className={WELL}>
    <div className="flex items-center gap-2 px-3.5 pt-2.5 pb-1.5 text-xs">
      <Icon name="file" className="w-3.5 h-3.5 text-fg-muted" /><span className="font-semibold text-fg">{file}</span><span className="text-fg-muted truncate">{where}</span>
      <span className="ml-auto"><Count add={lines.filter((l) => l[0] === '+').length} del={lines.filter((l) => l[0] === '-').length} /></span>
    </div>
    <div className="pb-2 font-mono">
      {lines.map(([k, n, t], i) => (
        <div key={i} className={`flex ${TINT[k]}`}>
          <span className="w-10 shrink-0 text-right pr-2 text-fg-muted select-none tabular-nums">{n}</span>
          <span className="w-4 shrink-0 text-fg-dim select-none">{k === '-' ? '−' : k}</span>
          <pre className="yc-code min-w-0 whitespace-pre-wrap text-fg"><Code text={t} lang={lang} /></pre>
        </div>
      ))}
    </div>
  </div>
);

export const Foot = ({ children }: { children: ReactNode }) => <div className="flex flex-col-reverse sm:flex-row sm:items-center gap-2 px-3 py-3">{children}</div>;
export const Key = ({ children }: { children: ReactNode }) => <kbd className="min-w-[20px] h-5 px-1 rounded-md bg-canvas/70 text-fg-dim text-[11px] font-sans font-medium flex items-center justify-center">{children}</kbd>;

/** A full-width answer. `on` is the one Enter would press. */
export const Answer = ({ k, title, hint, on, input, onClick }: { k: ReactNode; title: ReactNode; hint?: ReactNode; on?: boolean; input?: boolean; onClick?: () => void }) => (
  <button type="button" onClick={onClick} className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-left ${on ? 'bg-accent text-on-accent' : input ? 'bg-canvas/60' : 'bg-canvas/60 hover:bg-canvas'}`}>
    <span className={`w-5 h-5 shrink-0 rounded-md text-[11px] font-medium flex items-center justify-center ${on ? 'bg-on-accent/20' : 'bg-inset text-fg-2'}`}>{k}</span>
    <span className="min-w-0 flex-1 text-sm">
      <span className={input ? 'text-fg-muted' : 'font-medium'}>{title}</span>
      {hint && <span className={`block text-xs mt-0.5 ${on ? 'text-on-accent/85' : 'text-fg-dim'}`}>{hint}</span>}
    </span>
    {on && <span className="hidden sm:inline text-xs text-on-accent/85">Enter</span>}
  </button>
);

export const Mark = ({ bad }: { bad?: boolean }) => (
  <span className={`w-5 h-5 shrink-0 rounded-full flex items-center justify-center ${bad ? 'bg-red-500/20' : 'bg-accent/15'}`}>{bad ? <FailIcon className="w-3.5 h-3.5 text-fg" /> : <CheckIcon className="w-3.5 h-3.5 text-accent" />}</span>
);
export const Chevron = ({ open }: { open?: boolean }) => <ChevronIcon className="w-3.5 h-3.5 text-fg-muted" expanded={open} />;
