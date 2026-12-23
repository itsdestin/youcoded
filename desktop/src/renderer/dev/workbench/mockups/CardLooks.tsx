// Proposed chat cards drawn inside the real chat window: ?seed=bubbles-look-<x>&cards=<name>.
import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Bubble, Change, Chevron, Command, Count, Field, Foot, Gap, Head, Icon, Main, Output, Quiet, StatusButton, toneStyle, type Glyph, type Line } from './card-parts';

const TITLE: Line[] = [[' ', 11, '<header className="top">'], ['-', 12, '  <h1>Home</h1>'], ['+', 12, '  <h1>Welcome back</h1>'], [' ', 13, '</header>']];
const Say = ({ children }: { children: ReactNode }) => <p className="text-sm leading-relaxed text-fg px-1.5 pt-0.5">{children}</p>;
const B = ({ children }: { children: ReactNode }) => <span className="font-medium text-fg">{children}</span>;

const Dot = ({ on }: { on: boolean }) => <span className={`w-4 h-4 shrink-0 rounded-full border-2 flex items-center justify-center ${on ? 'border-accent' : 'border-edge-strong'}`}>{on && <span className="w-1.5 h-1.5 rounded-full bg-accent" />}</span>;
/* ---- Claude Code's startup menus ---- */
const Screen = ({ dark }: { dark?: boolean }) => (
  <div className="px-2.5 py-2 font-mono text-[11px] leading-[1.65]" style={{ borderRadius: 'calc(var(--radius-control) - 4px)', background: dark ? '#1c1a22' : '#fff', color: dark ? '#e8e4f0' : '#2a2433' }}><span className="opacity-60">❯</span> fix the header<br /><span style={{ color: dark ? '#ff9aa5' : '#a3293a' }}>- Home</span><br /><span style={{ color: dark ? '#86dba4' : '#1d6b3c' }}>+ Welcome back</span></div>
);
const Tile = ({ dark, on, name }: { dark?: boolean; on?: boolean; name: string }) => (
  <div className="p-1 rounded-control bg-canvas/70 border-2" style={{ borderColor: on ? 'var(--accent)' : 'transparent' }}><Screen dark={dark} /><div className="flex items-center gap-2 px-1.5 py-1.5 text-[13px] font-medium text-fg"><Dot on={!!on} />{name}</div></div>
);
/* ---- Permission ---- */
const No = ({ grow }: { grow?: boolean }) => <StatusButton tone="no" solid={false} wide grow={grow}>No</StatusButton>;
const Yes = ({ grow }: { grow?: boolean }) => <StatusButton tone="yes" solid={false} wide grow={grow}>Yes</StatusButton>;
const ForChat = ({ grow }: { grow?: boolean }) => <StatusButton tone="always" solid={false} grow={grow}>Allow edits in this chat</StatusButton>;
const Edit = () => <Change file="Header.tsx" where="src/components" lines={TITLE} />;
const Ask = ({ aside, behind, after }: { aside?: string; behind?: number; after?: ReactNode }) => (
  <Bubble behind={behind}><Head icon="pencil" title="Change the page title?" aside={aside} /><Edit /><Foot><ForChat /><Gap /><No /><Yes /></Foot>{after}</Bubble>
);
const Then = () => <p className="px-1.5 pt-2.5 pb-0.5 text-xs text-fg-dim">Next: install date-fns, then build the app</p>;

const MenuRow = ({ title, hint, on }: { title: string; hint: ReactNode; on?: boolean }) => (
  <div className={`px-2.5 py-1.5 ${on ? 'bg-inset' : ''}`} style={{ borderRadius: 'calc(var(--radius-control) - 5px)' }}><p className="text-[13px] font-medium text-fg">{title}</p><p className="text-xs text-fg-dim">{hint}</p></div>
);
const Mono = ({ children }: { children: ReactNode }) => <span className="font-mono text-[11.5px]">{children}</span>;
const AskMenu = () => (<>
  <Bubble><Head icon="terminal" title="Build the app?" /><Command text="npm run build" /><Foot><StatusButton tone="always" solid={false} menu>Always allow</StatusButton><Gap /><No /><Yes /></Foot></Bubble>
  <div className="layer-surface ml-[26px] -mt-1 w-[290px] p-[5px] rounded-control relative">
    <MenuRow title="Always, this command" hint={<Mono>npm run build</Mono>} on /><MenuRow title="Always, any project script" hint={<Mono>npm run …</Mono>} />
  </div>
</>);
const AskNo = () => <Bubble><Head icon="terminal" title="Build the app?" /><Command text="npm run build" /><Foot><Field>Do this instead…</Field><Quiet>Back</Quiet><StatusButton tone="no" solid={false}>Say no</StatusButton></Foot></Bubble>;

/* ---- Where the buttons go ---- */
type Place = 'foot' | 'top' | 'wide';
const Colors = ({ at }: { at: Place }) => (
  <Bubble><Head icon="palette" title="Pick Claude Code’s colors" actions={at === 'top' ? <Main>Continue</Main> : undefined} />
    <div className="grid grid-cols-2 gap-2"><Tile name="Light" on /><Tile name="Dark" dark /></div>
    <Foot>{at === 'foot' ? <><Quiet>More <Chevron /></Quiet><Gap /><Main>Continue</Main></> : at === 'top' ? <Quiet grow>More colors <Chevron /></Quiet> : <><Quiet grow>More <Chevron /></Quiet><Main grow>Continue</Main></>}</Foot></Bubble>
);
const Permit = ({ at }: { at: Place }) => (
  <Bubble><Head icon="pencil" title="Change the page title?" actions={at === 'top' ? <><No /><Yes /></> : undefined} /><Edit />
    <Foot>{at === 'foot' ? <><ForChat /><Gap /><No /><Yes /></> : at === 'top' ? <ForChat grow /> : <><ForChat grow /><No grow /><Yes grow /></>}</Foot></Bubble>
);
const Placed = ({ at }: { at: Place }) => <><Permit at={at} /><Colors at={at} /></>;

/* ---- Finished work: always one row, closed above and open below ---- */
const FAIL = 'FAIL  tests/chat-scroll.test.ts\n  ✕ keeps your place while a reply arrives';
const Bad = ({ children }: { children: ReactNode }) => <span className="px-1.5 rounded-md border font-medium" style={toneStyle('no', false)}>{children}</span>;
const STEPS: Array<[Glyph, ReactNode, ReactNode]> = [
  ['search', <>Read <B>ChatView.tsx</B> and 3 more</>, null], ['search', <>Searched for <B>scrollToBottom</B></>, null],
  ['pencil', <>Edited <B>ChatView.tsx</B></>, <Count key="c" add={12} del={3} />], ['terminal', <>Ran the tests</>, <Bad key="b">2 failed</Bad>],
];
const List = () => <div className="space-y-1.5 text-[13px] text-fg-2">{STEPS.map(([g, t, end], i) => <div key={i} className="flex items-center gap-2"><Icon name={g} className="w-3.5 h-3.5 text-fg-muted" /><span className="flex-1 min-w-0">{t}</span><span className="text-xs">{end}</span></div>)}<Output text={FAIL} /></div>;
const Kinds = ({ bad }: { bad?: boolean }) => <span className="flex items-center gap-3 text-fg-2">{([['search', bad ? 5 : 2], ['pencil', 1], ['terminal', 1]] as Array<[Glyph, number]>).map(([g, n]) => <span key={g} className="flex items-center gap-1 tabular-nums"><Icon name={g} className="w-3.5 h-3.5" />{n}</span>)}</span>;
type RowStyle = 'pill' | 'line' | 'counts' | 'base';
const Summary = ({ as, bad }: { as: RowStyle; bad?: boolean }) => (<>
  {as === 'counts' ? <Kinds bad={bad} /> : <><Icon name={bad ? 'cross' : 'check'} className="w-3.5 h-3.5 text-fg-muted" /><span className="min-w-0 truncate text-fg-2">Edited <B>{bad ? 'ChatView.tsx' : 'chat-scroll.test.ts'}</B> and ran the tests</span></>}
  {bad ? <Bad>2 failed</Bad> : <span className="text-fg-dim">{as === 'counts' ? 'Tests passed' : 'all passed'}</span>}
</>);
const Turn = ({ as, bad, open, children }: { as: RowStyle; bad?: boolean; open?: boolean; children: ReactNode }) => {
  const box = { pill: 'mt-2.5 rounded-control border border-edge-strong', counts: 'mt-2.5 rounded-control border border-edge-strong', line: 'mt-1', base: 'mt-3 -mx-2.5 -mb-2.5 bg-canvas/60' }[as];
  const pad = { pill: 'px-3', counts: 'px-3', line: 'px-1.5', base: 'px-4' }[as];
  return <Bubble width={540}><Say>{children}</Say><div className={box} style={as === 'base' ? { borderRadius: '0 0 calc(var(--radius-control) + 10px) 6px' } : undefined}><div className={`h-8 flex items-center gap-2 text-[13px] ${pad}`}><Summary as={as} bad={bad} /><span className="ml-auto"><Chevron open={open} /></span></div>{open && <div className={`${pad} pb-3 pt-0.5`}><List /></div>}</div></Bubble>;
};
const Steps = ({ as }: { as: RowStyle }) => <><Turn as={as}>Fixed. The two tests expected the old order, so I updated them.</Turn><Turn as={as} bad open>The chat jumped because it scrolled before your new message was drawn. I swapped the order.</Turn></>;

/* ---- Questions ---- */
type Opt = [string, string];
const TRIM: Opt[] = [['Green', 'Natural contrast'], ['Yellow', 'Sunny accent'], ['Same as the walls', 'Quiet and simple']];
const LONG: Opt[] = [
  ['Move everything to the new design now', 'Every page changes at once. It looks consistent from day one, but anything we missed will be visible to everyone.'],
  ['Change one page at a time', 'Slower, and the app looks mixed for a few weeks, but each page can be checked before the next one starts.'],
  ['Only use it for new pages', 'Nothing existing breaks. The old and new looks stay side by side until someone goes back to finish.'],
];
const Rows = ({ opts, on, go }: { opts: Opt[]; on?: number; go?: boolean }) => {
  const under = opts.some(([t, d]) => t.length > 20 || d.length > 40);
  return <div className="rounded-control bg-canvas/70 p-1">{opts.map(([t, d], i) => (
    <div key={t} className={`flex gap-2.5 px-2.5 py-1.5 ${under ? 'items-start' : 'items-center'} ${on === i ? 'bg-accent/15' : ''}`} style={{ borderRadius: 'calc(var(--radius-control) - 4px)' }}>
      {!go && <span className={under ? 'pt-0.5' : ''}><Dot on={on === i} /></span>}
      <div className={`flex-1 min-w-0 ${under ? '' : 'flex items-baseline gap-2.5'}`}><p className="text-[13px] font-medium text-fg">{t}</p><p className={`text-xs text-fg-dim ${under ? 'pt-0.5 leading-relaxed' : ''}`}>{d}</p></div>
      {go && <Icon name="next" className="w-3.5 h-3.5 text-fg-muted self-center" />}
    </div>
  ))}</div>;
};
const Else = () => <Foot><Field>Something else…</Field></Foot>;
const Nav = ({ name }: { name: 'back' | 'next' }) => <button type="button" aria-label={name} className="w-8 h-8 shrink-0 rounded-control border border-edge-strong text-fg-2 inline-flex items-center justify-center"><Icon name={name} /></button>;
const Q = 'And the trim?';
const QTop = () => <Bubble><Head icon="question" title={Q} aside="2 of 3" actions={<><Quiet>Back</Quiet><Main>Next</Main></>} /><Rows opts={TRIM} on={1} /><Else /></Bubble>;
const QPress = () => <Bubble><Head icon="question" title={Q} aside="2 of 3" actions={<Quiet>Back</Quiet>} /><Rows opts={TRIM} go /><Else /></Bubble>;
const QFold = () => <Bubble><div className="flex items-center gap-2 pl-1.5 pb-2 text-[13px]"><Icon name="check" className="w-[17px] h-[17px] text-fg-muted" /><span className="text-fg-dim">Walls</span><span className="flex-1 font-medium text-fg">Terracotta</span><Quiet>Change</Quiet></div><Head icon="question" title={Q} aside="2 of 3" actions={<Main>Next</Main>} /><Rows opts={TRIM} on={1} /><Else /></Bubble>;
const QArrows = () => <Bubble><Head icon="question" title={Q} actions={<span className="flex items-center gap-2 text-xs text-fg-dim tabular-nums"><Nav name="back" />2 of 3<Nav name="next" /></span>} /><Rows opts={TRIM} on={1} /><Else /><Foot><Main grow>Next</Main></Foot></Bubble>;
const QLong = () => <Bubble><Head icon="question" title="How should we move the app to the new design without breaking what people already use?" aside="2 of 3" actions={<><Quiet>Back</Quiet><Main>Next</Main></>} /><Rows opts={LONG} on={1} /><Else /></Bubble>;

const VIEWS: Record<string, () => ReactNode> = {
  'ask-count': () => <Ask aside="1 of 3" />, 'ask-next': () => <Ask aside="1 of 3" after={<Then />} />, 'ask-stack': () => <Ask aside="1 of 3" behind={2} />,
  'ask-menu': AskMenu, 'ask-no': AskNo,
  'startup-foot': () => <Placed at="foot" />, 'startup-top': () => <Placed at="top" />, 'startup-wide': () => <Placed at="wide" />,
  'steps-pill': () => <Steps as="pill" />, 'steps-line': () => <Steps as="line" />, 'steps-counts': () => <Steps as="counts" />, 'steps-base': () => <Steps as="base" />,
  'question-top': QTop, 'question-press': QPress, 'question-fold': QFold, 'question-arrows': QArrows, 'question-long': QLong,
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
