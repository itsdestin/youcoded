// Proposed chat cards drawn inside the real chat window: ?seed=bubbles-look-<x>&cards=<name>.
import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Bubble, Change, Chevron, Command, Count, Field, Foot, Gap, Head, Icon, Main, Output, Quiet, StatusButton, WELL, toneStyle, type Glyph, type Line } from './card-parts';

const TITLE: Line[] = [[' ', 11, '<header className="top">'], ['-', 12, '  <h1>Home</h1>'], ['+', 12, '  <h1>Welcome back</h1>'], [' ', 13, '</header>']];
const Say = ({ children }: { children: ReactNode }) => <p className="text-sm leading-relaxed text-fg px-1.5 pt-0.5">{children}</p>;
const B = ({ children }: { children: ReactNode }) => <span className="font-medium text-fg">{children}</span>;

/* ---- Permission ---- */
type Weight = 'solid' | 'soft' | 'mixed';
const Answers = ({ w }: { w: Weight }) => (
  <Foot><StatusButton tone="always" solid={w === 'solid'} menu>Always allow</StatusButton><Gap /><StatusButton tone="no" solid={w === 'solid'} wide>No</StatusButton><StatusButton tone="yes" solid={w !== 'soft'} wide>Yes</StatusButton></Foot>
);
const Ask = ({ w, behind = 2 }: { w: Weight; behind?: number }) => <Bubble behind={behind}><Head icon="pencil" title="Change the page title?" aside={behind ? `1 of ${behind + 1}` : undefined} /><Change file="Header.tsx" where="src/components" lines={TITLE} /><Answers w={w} /></Bubble>;
const MenuRow = ({ title, hint, on }: { title: string; hint: ReactNode; on?: boolean }) => (
  <div className={`px-2.5 py-1.5 ${on ? 'bg-inset' : ''}`} style={{ borderRadius: 'calc(var(--radius-control) - 5px)' }}><p className="text-[13px] font-medium text-fg">{title}</p><p className="text-xs text-fg-dim">{hint}</p></div>
);
const Mono = ({ children }: { children: ReactNode }) => <span className="font-mono text-[11.5px]">{children}</span>;
const AskMenu = () => (<>
  <Bubble><Head icon="terminal" title="Build the app?" /><Command text="npm run build" /><Answers w="mixed" /></Bubble>
  <div className="layer-surface ml-[26px] -mt-1 w-[290px] p-[5px] rounded-control relative">
    <MenuRow title="For this chat" hint="Asks again in a new chat" on /><MenuRow title="Always, this command" hint={<Mono>npm run build</Mono>} /><MenuRow title="Always, any project script" hint={<Mono>npm run …</Mono>} />
  </div>
</>);
const AskNo = () => (
  <Bubble><Head icon="terminal" title="Build the app?" /><Command text="npm run build" /><Foot><Field>Do this instead…</Field><Quiet>Back</Quiet><StatusButton tone="no" solid>Say no</StatusButton></Foot></Bubble>
);

/* ---- Finished work ---- */
const FAIL = 'FAIL  tests/chat-scroll.test.ts\n  ✕ keeps your place while a reply arrives\n  ✕ jumps to the newest message when you send';
const DONE = 'The chat jumped because it scrolled before your new message was drawn. I swapped the order.';
const Chip = ({ icon, children, bad, on }: { icon: Glyph; children: ReactNode; bad?: boolean; on?: boolean }) => (
  <span className={`h-7 px-2.5 rounded-control border text-xs inline-flex items-center gap-1.5 text-fg ${bad ? '' : on ? 'border-edge-strong bg-canvas' : 'border-transparent bg-canvas/60'}`} style={bad ? toneStyle('no', false) : undefined}><Icon name={icon} className="w-3.5 h-3.5 text-fg-2" />{children}</span>
);
const StepsChips = () => (
  <Bubble width={540}><Say>{DONE}</Say>
    <div className="flex flex-wrap gap-1.5 pt-2.5"><Chip icon="search">Looked at 4 files</Chip><Chip icon="pencil">ChatView.tsx <Count add={12} del={3} /></Chip><Chip icon="terminal" bad>2 tests failed <Chevron open /></Chip></div>
    <div className="pt-1.5"><Output text={FAIL} /></div>
  </Bubble>
);
const Strip = ({ children }: { children: ReactNode }) => (
  <div className="in-view flex px-4 py-0.5"><div className="assistant-bubble bg-inset flex items-center gap-2 text-xs text-fg-dim" style={{ padding: '6px 12px', borderRadius: 'var(--radius-control)' }}>{children}</div></div>
);
const StepsStrip = () => (<>
  <Strip><Icon name="search" className="w-3.5 h-3.5" />Read <B>4 files</B> and searched for <B>“scrollToBottom”</B><Chevron /></Strip>
  <Strip><Icon name="pencil" className="w-3.5 h-3.5" />Edited <B>ChatView.tsx</B><Count add={12} del={3} /><Chevron /></Strip>
  <Strip><Icon name="terminal" className="w-3.5 h-3.5" />Ran the tests <Token bad>2 failed</Token><Chevron /></Strip>
  <Bubble width={540}><Say>{DONE}</Say></Bubble>
</>);
const Part = ({ label, children, end }: { label: string; children: ReactNode; end?: ReactNode }) => (
  <div className="flex items-baseline gap-3 px-3 py-[5px] text-[13px]"><span className="w-[68px] shrink-0 text-xs text-fg-dim">{label}</span><span className="min-w-0 flex-1 text-fg">{children}</span><span className="text-xs text-fg-dim">{end}</span></div>
);
const StepsReceipt = () => (
  <Bubble width={540}><Say>{DONE}</Say>
    <div className="mt-2.5 rounded-control bg-canvas/70 py-1.5"><Part label="Changed" end={<Count add={12} del={3} />}><B>ChatView.tsx</B></Part><Part label="Tested" end={<Chevron />}><B>2 failed</B>, 41 passed</Part><Part label="Looked at" end={<Chevron />}>ChatView.tsx, InputBar.tsx and 2 more</Part></div>
  </Bubble>
);
const Token = ({ children, bad }: { children: ReactNode; bad?: boolean }) => <span className="inline-flex items-center gap-1 px-1.5 rounded-md border border-transparent bg-canvas/80 font-medium text-fg align-baseline" style={bad ? toneStyle('no', false) : undefined}>{children}</span>;
const StepsSentence = () => (
  <Bubble width={540}><Say>{DONE}</Say>
    <p className="px-1.5 pt-2 pb-0.5 text-[13px] leading-[1.95] text-fg-dim">Read <Token>4 files</Token>, searched for <Token>scrollToBottom</Token>, changed <Token>ChatView.tsx <Count add={12} del={3} /></Token> and ran the tests: <Token bad>2 failed</Token></p>
  </Bubble>
);

/* ---- Questions ---- */
const WALLS: Array<[string, string]> = [['Blue', 'Calm and bright'], ['Terracotta', 'Warm, and hides scuffs'], ['Soft white', 'Makes a small room feel bigger']];
const Dot = ({ on }: { on: boolean }) => <span className={`w-4 h-4 shrink-0 rounded-full border-2 flex items-center justify-center ${on ? 'border-accent' : 'border-edge-strong'}`}>{on && <span className="w-1.5 h-1.5 rounded-full bg-accent" />}</span>;
const Options = ({ on, set }: { on: number; set: (n: number) => void }) => (
  <div className="rounded-control bg-canvas/70 p-1">{WALLS.map(([t, d], i) => (
    <button key={t} type="button" onClick={() => set(i)} className={`w-full flex items-center gap-2.5 px-2.5 py-1.5 text-left ${on === i ? 'bg-accent/15' : ''}`} style={{ borderRadius: 'calc(var(--radius-control) - 4px)' }}><Dot on={on === i} /><span className="text-[13px] font-medium text-fg w-[84px]">{t}</span><span className="text-xs text-fg-dim">{d}</span></button>
  ))}</div>
);
const QList = () => { const [on, set] = useState(0); return <Bubble behind={1}><Head icon="question" title="What color for the walls?" aside="1 of 2" /><Options on={on} set={set} /><Foot><Field>Something else…</Field><Quiet>Skip</Quiet><Main>Next</Main></Foot></Bubble>; };
const QTabs = () => { const [on, set] = useState(0); return (
  <Bubble><div className="flex items-center gap-1 pb-2"><span className="h-7 px-3 rounded-control bg-accent text-on-accent text-xs font-medium inline-flex items-center">Walls</span><span className="h-7 px-3 rounded-control text-fg-2 text-xs font-medium inline-flex items-center">Trim</span></div>
    <p className="px-1.5 pb-2 text-sm font-semibold text-fg">What color for the walls?</p><Options on={on} set={set} /><Foot><Field>Something else…</Field><Quiet>Skip</Quiet><Main>Next</Main></Foot></Bubble>
); };
const PickChip = ({ t, on }: { t: string; on?: boolean }) => <span className={`h-8 px-3 rounded-control border text-[13px] font-medium inline-flex items-center ${on ? 'bg-accent text-on-accent border-transparent' : 'border-edge-strong text-fg'}`}>{t}</span>;
const Ask2 = ({ q, opts, on, hint }: { q: string; opts: string[]; on: number; hint: string }) => (
  <div className="px-1.5 pb-3"><p className="text-sm font-semibold text-fg pb-1.5">{q}</p><div className="flex flex-wrap gap-1.5">{opts.map((o, i) => <PickChip key={o} t={o} on={i === on} />)}<PickChip t="Other…" /></div><p className="pt-1.5 text-xs text-fg-dim">{hint}</p></div>
);
const QChips = () => <Bubble><div className="pt-0.5" /><Ask2 q="What color for the walls?" opts={['Blue', 'Terracotta', 'Soft white']} on={0} hint="Calm and bright" /><Ask2 q="And the trim?" opts={['Green', 'Yellow']} on={1} hint="Sunny accent" /><div className="flex gap-2"><Gap /><Quiet>Skip</Quiet><Main>Send answers</Main></div></Bubble>;
const QDetail = () => (
  <Bubble width={540} behind={1}><Head icon="question" title="What color for the walls?" aside="1 of 2" />
    <div className="flex gap-2"><div className="w-[150px] shrink-0 space-y-0.5">{WALLS.map(([t], i) => <div key={t} className={`px-3 h-8 rounded-control text-[13px] font-medium flex items-center ${i === 1 ? 'bg-accent text-on-accent' : 'text-fg'}`}>{t}</div>)}<div className="px-3 h-8 text-[13px] text-fg-dim flex items-center">Something else…</div></div>
      <div className={`${WELL} flex-1 px-3.5 py-2.5`}><p className="text-[13px] font-semibold text-fg">Terracotta</p><p className="pt-0.5 text-[13px] text-fg-2">Warm, and hides scuffs. Makes the room feel smaller, so it suits a bedroom more than an office.</p></div></div>
    <Foot><Gap /><Quiet>Skip</Quiet><Main>Next</Main></Foot></Bubble>
);

/* ---- Claude Code's startup menus ---- */
const Screen = ({ dark }: { dark?: boolean }) => (
  <div className="px-2.5 py-2 font-mono text-[11px] leading-[1.65]" style={{ borderRadius: 'calc(var(--radius-control) - 4px)', background: dark ? '#1c1a22' : '#fff', color: dark ? '#e8e4f0' : '#2a2433' }}><span className="opacity-60">❯</span> fix the header<br /><span style={{ color: dark ? '#ff9aa5' : '#a3293a' }}>- Home</span><br /><span style={{ color: dark ? '#86dba4' : '#1d6b3c' }}>+ Welcome back</span></div>
);
const Tile = ({ dark, on, name }: { dark?: boolean; on?: boolean; name: string }) => (
  <div className="p-1 rounded-control bg-canvas/70 border-2" style={{ borderColor: on ? 'var(--accent)' : 'transparent' }}><Screen dark={dark} /><div className="flex items-center gap-2 px-1.5 py-1.5 text-[13px] font-medium text-fg"><Dot on={!!on} />{name}</div></div>
);
const StartColors = () => <Bubble><Head icon="palette" title="Pick Claude Code’s colors" /><div className="grid grid-cols-2 gap-2"><Tile name="Light" on /><Tile name="Dark" dark /></div><Foot><Quiet>More <Chevron /></Quiet><Gap /><Main>Continue</Main></Foot></Bubble>;
const StartTrust = () => <Bubble><Head icon="folder" title="Trust this folder?" /><div className={`${WELL} px-3 py-2`}><p className="text-[13px] font-semibold text-fg">website</p><p className="text-xs text-fg-dim font-mono">~/projects/website</p></div><p className="px-1.5 pt-2 text-xs text-fg-dim">Claude Code can read, change and run files here.</p><Foot><Gap /><StatusButton tone="no" solid={false} wide>No</StatusButton><StatusButton tone="yes" solid wide>Yes</StatusButton></Foot></Bubble>;
const Way = ({ t, d, on }: { t: string; d: string; on?: boolean }) => <div className={`flex items-center gap-2.5 px-2.5 py-1.5 ${on ? 'bg-accent/15' : ''}`} style={{ borderRadius: 'calc(var(--radius-control) - 4px)' }}><Dot on={!!on} /><div><p className="text-[13px] font-medium text-fg">{t}</p><p className="text-xs text-fg-dim">{d}</p></div></div>;
const StartSignIn = () => <Bubble><Head icon="person" title="How do you want to sign in?" /><div className="rounded-control bg-canvas/70 p-1"><Way t="My Claude plan" d="Individual, Team or Enterprise" on /><Way t="Pay as you go" d="Anthropic Console account" /><Way t="Another company" d="Bedrock, Microsoft Foundry or Google" /></div><Foot><Gap /><Main>Continue</Main></Foot></Bubble>;

const VIEWS: Record<string, () => ReactNode> = {
  'ask-solid': () => <Ask w="solid" />, 'ask-soft': () => <Ask w="soft" />, 'ask-mixed': () => <Ask w="mixed" />, 'ask-menu': AskMenu, 'ask-no': AskNo,
  'steps-chips': StepsChips, 'steps-strip': StepsStrip, 'steps-receipt': StepsReceipt, 'steps-sentence': StepsSentence,
  'question-list': QList, 'question-tabs': QTabs, 'question-chips': QChips, 'question-detail': QDetail,
  'startup-colors': StartColors, 'startup-trust': StartTrust, 'startup-signin': StartSignIn,
};

export default function CardLooks() {
  const View = VIEWS[new URLSearchParams(location.search).get('cards') ?? ''];
  const [host, setHost] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!View) return;
    // The practice app switches conversation after its first frame, so follow whichever chat is showing.
    const place = () => {
      const chat = [...document.querySelectorAll<HTMLElement>('.chat-scroll > div')].find((e) => e.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && e.getBoundingClientRect().height > 0);
      if (!chat || (host && chat.contains(host))) return;
      host?.remove();
      const el = document.createElement('div');
      chat.appendChild(el);
      setHost(el);
    };
    place();
    const t = setInterval(place, 100);
    return () => clearInterval(t);
  }, [View, host]);
  return host && View ? createPortal(<View />, host) : null;
}
