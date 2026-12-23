// Proposed chat cards drawn inside the real chat window: ?seed=bubbles-look-<x>&cards=<name>.
import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '../../../components/ui/Button';
import { ChevronIcon } from '../../../components/Icons';
import { Answer, Change, Chevron, Command, Count, Foot, Head, Icon, Key, Mark, Surface, type Glyph, type Line } from './card-parts';

const TITLE: Line[] = [[' ', 11, '<header className="top">'], ['-', 12, '  <h1>Home</h1>'], ['+', 12, '  <h1>Welcome back</h1>'], [' ', 13, '</header>']];
const CMD = 'npm install date-fns';
const Say = ({ children }: { children: ReactNode }) => <p className="text-sm leading-relaxed text-fg">{children}</p>;

const Field = ({ children }: { children: ReactNode }) => <span className="sm:flex-1 min-w-0 rounded-xl bg-canvas/60 px-3.5 py-2 text-sm text-fg-muted truncate">{children}</span>;

/* ---- Permission ---- */
const FootButtons = ({ always }: { always: string }) => (
  <Foot>
    <Button variant="secondary" size="lg" className="bg-canvas/50">{always}</Button><span className="hidden sm:block flex-1" />
    <Button variant="secondary" size="lg">No</Button><Button size="lg" className="px-6">Yes</Button>
  </Foot>
);
const AskFoot = () => (<>
  <Surface><Head icon="pencil" title="Change the page title?" /><Change file="Header.tsx" where="src/components" lines={TITLE} /><FootButtons always="Allow all edits in this chat" /></Surface>
  <Surface><Head icon="terminal" title="Install the date-fns package?" sub="Adds it to this project from npm" /><Command text={CMD} /><FootButtons always="Always allow this" /></Surface>
</>);
const Rows = ({ children }: { children: ReactNode }) => <div className="p-3 space-y-1.5">{children}</div>;
const AskRows = () => (<>
  <Surface><Head icon="pencil" title="Change the page title?" /><Change file="Header.tsx" where="src/components" lines={TITLE} />
    <Rows><Answer k="1" title="Yes" on /><Answer k="2" title="Yes, and allow all edits in this chat" /><Answer k="3" title="No, do this instead…" input /></Rows></Surface>
  <Surface><Head icon="terminal" title="Install the date-fns package?" sub="Adds it to this project from npm" /><Command text={CMD} />
    <Rows><Answer k="1" title="Yes" on /><Answer k="2" title="Yes, and don’t ask again for this command" /><Answer k="3" title="No, do this instead…" input /></Rows></Surface>
</>);
const Dock = ({ children }: { children: ReactNode }) => (
  <div className="px-3 pb-2"><div className="bg-inset rounded-[20px] overflow-hidden border border-edge-card">{children}</div></div>
);
const AskDock = () => (
  <Dock><Head icon="pencil" title="Change the page title?" aside="1 of 2" /><Change file="Header.tsx" where="src/components" lines={TITLE} />
    <Foot><Field>Or tell it what to do instead…</Field>
      <Button variant="secondary" size="lg" className="bg-canvas/50">Allow all edits</Button><Button variant="secondary" size="lg">No</Button><Button size="lg" className="px-6">Yes</Button></Foot></Dock>
);

/* ---- Finished work ---- */
const Row = ({ icon, verb, what, end, bad }: { icon: Glyph; verb: string; what: ReactNode; end?: ReactNode; bad?: boolean }) => (
  <div className="flex items-center gap-2.5 h-8 text-sm">
    <Icon name={icon} className="w-4 h-4 text-fg-muted" /><span className="text-fg-dim">{verb}</span><span className="font-medium text-fg truncate">{what}</span>
    <span className="ml-auto pl-3 flex items-center gap-2 text-xs text-fg-dim">{end}{bad && <Mark bad />}</span>
  </div>
);
const FAIL = 'FAIL  tests/chat-scroll.test.ts\n  ✕ keeps your place while a reply arrives\n  ✕ jumps to the newest message when you send\n\n2 failed, 41 passed';
const Output = ({ className = '' }: { className?: string }) => <pre className={`rounded-xl bg-canvas px-3.5 py-2.5 text-[12.5px] leading-[1.6] font-mono text-fg-2 whitespace-pre-wrap ${className}`}>{FAIL}</pre>;
const Bubble = ({ children }: { children: ReactNode }) => <Surface className="w-[580px] max-w-[92%] px-5 py-4">{children}</Surface>;
const Summary = ({ open }: { open?: boolean }) => (
  <div className="flex items-center gap-2 text-sm"><Mark bad /><span className="text-fg"><span className="font-medium">Edited ChatView.tsx</span><span className="text-fg-dim"> and ran the tests: </span><span className="font-medium">2 failed</span></span><span className="text-xs text-fg-muted">+5 more</span><span className="ml-auto"><Chevron open={open} /></span></div>
);
const StepList = () => (<>
  <Row icon="file" verb="Read" what="ChatView.tsx, InputBar.tsx" end="4 files" />
  <Row icon="search" verb="Searched for" what="“scrollToBottom”" end="12 matches" />
  <Row icon="pencil" verb="Edited" what="ChatView.tsx" end={<Count add={12} del={3} />} />
  <Row icon="terminal" verb="Ran" what="the tests" end="2 failed" bad />
</>);
const T1 = 'The chat jumped because it scrolled before your new message was drawn. I swapped the order.';
const StepsLine = () => (<>
  <Bubble><Say>{T1}</Say><div className="mt-3"><Summary open /><div className="mt-2 pl-7"><StepList /><Output className="mt-1.5" /></div></div></Bubble>
  <Bubble><Say>Fixed. The two tests expected the old order, so I updated them.</Say><div className="mt-3 flex items-center gap-2 text-sm"><Mark /><span className="text-fg"><B>Edited chat-scroll.test.ts</B><span className="text-fg-dim"> and ran the tests: </span><B>43 passed</B></span><span className="ml-auto"><Chevron /></span></div></Bubble>
</>);
const RailStep = ({ icon, children, last, end }: { icon: Glyph; children: ReactNode; last?: boolean; end?: ReactNode }) => (
  <div className="relative flex gap-3 pb-3">
    {!last && <span className="absolute left-[13px] top-7 bottom-0 w-0.5 rounded-full bg-accent/25" />}
    <span className="w-7 h-7 shrink-0 rounded-full bg-accent/15 text-accent flex items-center justify-center"><Icon name={icon} className="w-3.5 h-3.5" /></span>
    <div className="min-w-0 flex-1 text-sm pt-1 text-fg-dim">{children}</div><span className="pt-1.5 text-xs text-fg-dim">{end}</span>
  </div>
);
const B = ({ children }: { children: ReactNode }) => <span className="font-medium text-fg">{children}</span>;
const StepsRail = () => (
  <Bubble><Say>I’ll find where the chat scrolls first.</Say>
    <div className="mt-3">
      <RailStep icon="file" end="4 files">Read <B>ChatView.tsx</B>, <B>InputBar.tsx</B> and 2 more</RailStep>
      <RailStep icon="search" end="12 matches">Searched for <B>“scrollToBottom”</B></RailStep>
      <RailStep icon="pencil" end={<Count add={12} del={3} />}>Edited <B>ChatView.tsx</B></RailStep>
      <RailStep icon="terminal" end={<span className="flex items-center gap-2">2 failed<Mark bad /></span>} last>Ran <B>the tests</B><Output className="mt-2" /></RailStep>
    </div><Say>{T1}</Say>
  </Bubble>
);
const Result = ({ icon, title, sub, end, button, bad }: { icon: Glyph; title: string; sub: string; end?: ReactNode; button: string; bad?: boolean }) => (
  <div className={`flex items-center gap-3 rounded-xl px-3 py-2.5 ${bad ? 'bg-red-500/15' : 'bg-canvas/70'}`}>
    <Icon name={icon} className="w-[18px] h-[18px] text-fg-2" /><div className="min-w-0 flex-1"><p className="text-sm font-medium text-fg">{title}</p><p className="text-xs text-fg-dim truncate">{sub}</p></div>{end}<Button variant="secondary">{button}</Button>
  </div>
);
const StepsResults = () => (
  <Bubble><Say>{T1}</Say>
    <div className="mt-3 space-y-1.5">
      <Result icon="pencil" title="ChatView.tsx" sub="Scrolls after the message is drawn" end={<Count add={12} del={3} />} button="See change" />
      <Result icon="terminal" title="2 tests failed" sub="41 passed" button="See output" bad />
    </div>
    <div className="mt-3 flex items-center gap-2 text-xs text-fg-dim"><Icon name="search" className="w-3.5 h-3.5" />Read 4 files and searched once<Chevron /></div>
  </Bubble>
);

/* ---- Questions ---- */
const OPTS: Array<[string, string]> = [['Blue', 'Calm and bright'], ['Terracotta', 'Warm, and hides scuffs'], ['Soft white', 'Makes a small room feel bigger']];
const QRows = () => {
  const [on, setOn] = useState(0);
  return <Surface><Head icon="question" title="What color for the walls?" aside="1 of 2" /><div className="px-3 pb-3 space-y-1.5">{OPTS.map(([t, d], i) => <Answer key={t} k={i + 1} title={t} hint={d} on={on === i} onClick={() => setOn(i)} />)}<Answer k="4" title="Something else…" input /></div></Surface>;
};
const Pick = ({ t, d, on, onClick }: { t: string; d: string; on: boolean; onClick: () => void }) => (
  <button type="button" onClick={onClick} className="w-full flex items-center gap-3 px-3 py-2 rounded-xl text-left hover:bg-canvas/60">
    <span className={`w-[18px] h-[18px] shrink-0 rounded-full border-2 flex items-center justify-center ${on ? 'border-accent' : 'border-edge-strong'}`}>{on && <span className="w-2 h-2 rounded-full bg-accent" />}</span>
    <span className="text-sm font-medium text-fg">{t}</span><span className="text-xs text-fg-dim">{d}</span>
  </button>
);
const QSheet = () => {
  const [w, setW] = useState(0); const [t, setT] = useState(1);
  const trim: Array<[string, string]> = [['Green', 'Natural contrast'], ['Yellow', 'Sunny accent']];
  return <Surface><Head icon="question" title="Two quick choices for the room" />
    <div className="mx-3 rounded-xl bg-canvas/50 py-2"><p className="px-3 pt-1 pb-1 text-xs font-medium text-fg-dim">Walls</p>{OPTS.map(([a, b], i) => <Pick key={a} t={a} d={b} on={w === i} onClick={() => setW(i)} />)}</div>
    <div className="mx-3 mt-2 rounded-xl bg-canvas/50 py-2"><p className="px-3 pt-1 pb-1 text-xs font-medium text-fg-dim">Trim</p>{trim.map(([a, b], i) => <Pick key={a} t={a} d={b} on={t === i} onClick={() => setT(i)} />)}</div>
    <Foot><Field>Add a note…</Field><Button variant="secondary" size="lg">Skip</Button><Button size="lg">Send answers</Button></Foot></Surface>;
};
const QDock = () => (
  <Dock><Head icon="question" title="What color for the walls?" aside="1 of 2" />
    <div className="px-3 grid grid-cols-1 sm:grid-cols-3 gap-2">{OPTS.map(([t, d], i) => <div key={t} className={`rounded-xl px-3.5 py-3 ${i === 0 ? 'bg-accent text-on-accent' : 'bg-canvas/70 text-fg'}`}><div className="flex items-center justify-between text-sm font-medium">{t}<Key>{i + 1}</Key></div><p className={`mt-0.5 text-xs ${i === 0 ? 'text-on-accent/85' : 'text-fg-dim'}`}>{d}</p></div>)}</div>
    <Foot><Field>Or type your own answer…</Field><Button variant="secondary" size="lg">Skip</Button><Button size="lg">Next</Button></Foot></Dock>
);

/* ---- Claude Code's startup menus ---- */
const Swatch = ({ dark, on, name, note }: { dark?: boolean; on?: boolean; name: string; note?: string }) => (
  <div className={`rounded-xl p-1.5 ${on ? 'bg-accent text-on-accent' : 'bg-canvas/70 text-fg'}`}>
    <div className="rounded-lg px-3 py-2.5 font-mono text-[11px] leading-[1.7]" style={{ background: dark ? '#1c1a22' : '#ffffff', color: dark ? '#e8e4f0' : '#2a2433' }}><span style={{ color: dark ? '#c9a3f0' : '#7a3bab' }}>❯</span> fix the header<br /><span style={{ background: dark ? '#234a34' : '#d5f2de' }}>+ Welcome back</span></div>
    <div className="px-2 pt-2 pb-1 flex items-baseline gap-2 text-sm font-medium">{name}{note && <span className="text-xs font-normal opacity-85">{note}</span>}</div>
  </div>
);
const Startup = () => (<>
  <Surface><Head icon="folder" title="Trust the folder “website”?" sub="~/projects/website" /><p className="px-4 pb-1 text-sm text-fg-2">Claude Code will be able to read, change and run files in it. Only say yes to folders you know.</p>
    <Foot><span className="hidden sm:block flex-1" /><Button variant="secondary" size="lg">No, close</Button><Button size="lg">Yes, trust it</Button></Foot></Surface>
  <Surface><Head icon="terminal" title="Pick colors for Claude Code" sub="Only changes the terminal view" /><div className="px-3 grid grid-cols-2 gap-2"><Swatch name="Light" note="Matches your app" on /><Swatch name="Dark" dark /></div>
    <Foot><Button variant="secondary" size="lg" className="bg-canvas/50">More choices <ChevronIcon className="w-3.5 h-3.5" /></Button><span className="hidden sm:block flex-1" /><Button size="lg">Continue</Button></Foot></Surface>
</>);

const CHAT: Record<string, () => ReactNode> = { 'ask-foot': AskFoot, 'ask-rows': AskRows, 'steps-line': StepsLine, 'steps-rail': StepsRail, 'steps-results': StepsResults, 'question-rows': QRows, 'question-sheet': QSheet, startup: Startup };
const DOCK: Record<string, () => ReactNode> = { 'ask-dock': AskDock, 'question-dock': QDock };

export default function CardLooks() {
  const name = new URLSearchParams(location.search).get('cards') ?? '';
  const [host, setHost] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!CHAT[name] && !DOCK[name]) return;
    const find = () => {
      const shown = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)].find((e) => e.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && e.getBoundingClientRect().height > 0);
      if (DOCK[name] && host?.isConnected) return;
      const at = CHAT[name] ? shown('.chat-scroll > div') : shown('.input-bar-container');
      if (!at || (host && at.contains(host))) return;
      host?.remove();
      const el = document.createElement('div');
      el.dataset.cardLook = name;
      if (CHAT[name]) at.appendChild(el); else { at.style.display = 'none'; at.before(el); }
      setHost(el);
    };
    find();
    const t = setInterval(find, 100);
    return () => clearInterval(t);
  }, [name, host]);
  const View = CHAT[name] ?? DOCK[name];
  return host && View ? createPortal(<View />, host) : null;
}
