// Proposed chat cards drawn inside the real chat window: ?seed=bubbles-look-<x>&cards=<name>.
import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { CheckIcon, ChevronIcon } from '../../../components/Icons';
import { Bubble, Change, Chevron, Command, Field, Foot, Gap, Head, Icon, Main, Quiet, StatusButton, WELL, toneStyle, type Glyph, type Line as DiffLine } from './card-parts';
import { REST_VIEWS } from './CardRest';

const TITLE: DiffLine[] = [[' ', 11, '<header className="top">'], ['-', 12, '  <h1>Home</h1>'], ['+', 12, '  <h1>Welcome back</h1>'], [' ', 13, '</header>']];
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

/* ---- Finished work: the closed row is the app's own; only what it opens changes ---- */
type Step = [kind: string, words: string, failed: number];
const STEPS = [["Bash", "See what changed recently", 0], ["Read", "search.ts", 0], ["Read", "list.ts", 0], ["Bash", "Find everywhere search is used", 0], ["Read", "header.ts", 0], ["Bash", "Run the search tests", 1], ["Edit", "search.ts", 0], ["Bash", "Run the search tests again", 0], ["Bash", "Check types and formatting", 0], ["Bash", "Time the search on a big list", 0], ["Edit", "list.ts", 0], ["Bash", "Build the site and check its size", 1], ["Bash", "Find what still uses the old search", 0], ["Edit", "menu.ts", 0], ["Bash", "Build the site again", 0], ["Bash", "Compare page speed before and after", 0], ["Bash", "Check the phone layout", 0], ["Bash", "Look for unused files", 0], ["Bash", "Test the empty list", 0], ["Bash", "Test very long recipe names", 0], ["Bash", "Check the menu links", 0], ["Bash", "Run every test", 0], ["Bash", "Count the skipped tests", 0], ["Bash", "Check the saved settings", 0], ["Bash", "Look at the error log", 0], ["Bash", "Test with no internet", 0], ["Bash", "Check the print page", 0], ["Bash", "Clear the old build", 0], ["Bash", "Build the final copy", 0], ["Bash", "Check the final copy opens", 0], ["Bash", "Save the work", 0], ["Bash", "Write the change notes", 0]] as Step[];
const GLYPH: Record<string, Glyph> = { Bash: 'terminal', Read: 'file', Edit: 'pencil' };
const wordsOf = ([k, w]: Step) => (k === 'Read' ? <>Read <B>{w}</B></> : k === 'Edit' ? <>Edited <B>{w}</B></> : w);
const Bad = ({ children }: { children: ReactNode }) => <span className="px-1.5 rounded-md border text-xs font-medium text-fg" style={toneStyle('no', false)}>{children}</span>;
const AppBubble = ({ children }: { children: ReactNode }) => <div className="in-view flex justify-start px-4 py-0.5"><div className="assistant-bubble max-w-[85%] w-[85%] break-words rounded-2xl rounded-bl-sm bg-inset text-sm text-fg px-5 pt-4 pb-3">{children}</div></div>;
const AppRow = ({ words, open, children }: { words: string; open?: boolean; children?: ReactNode }) => (
  <div className="mt-2 border border-edge rounded-lg overflow-hidden">
    <div className="w-full flex items-center gap-1.5 text-left px-3 py-1.5"><CheckIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" /><span className="text-fg-faint text-xs select-none">|</span><span className="text-xs text-fg-dim flex-1">{words}</span><ChevronIcon className="w-3.5 h-3.5 shrink-0 text-fg-muted" expanded={!!open} /></div>
    {children}
  </div>
);
const ROW = 'Ran 26 commands and read 3 files (+1 more) — 2 failed';
const Line = ({ s, open }: { s: Step; open?: boolean }) => (
  <div className="flex items-center gap-2 h-6 text-xs text-fg-2"><Icon name={GLYPH[s[0]]} className="w-3.5 h-3.5 text-fg-muted" /><span className="flex-1 min-w-0 truncate">{wordsOf(s)}</span>{!!s[2] && <Bad>Failed</Bad>}<Chevron open={open} /></div>
);
const CHAIN = ['npm run build 2>&1 | tail -5', 'du -sh dist', 'ls dist | wc -l'];
const Opened = () => (
  <div className="mb-1.5 mt-0.5 ml-[22px]"><div className={`${WELL} px-3 py-2 font-mono !text-[11.5px] text-fg`}>{CHAIN.map((c, i) => <div key={c} className="flex gap-2"><span className="text-fg-muted select-none">{i + 1}</span><span className="break-words min-w-0">{c}</span></div>)}
    <div className="mt-1.5 text-fg-dim">error: Cannot find module ./old-search<br />    at build.js:14</div></div></div>
);
const Scroll = ({ h, children }: { h: number; children: ReactNode }) => <div className="px-3 pb-2 overflow-y-auto" style={{ maxHeight: h }}>{children}</div>;
const Fold = ({ g, words, end, open }: { g: Glyph; words: string; end?: ReactNode; open?: boolean }) => <div className="flex items-center gap-2 h-7 text-xs text-fg-2"><Icon name={g} className="w-3.5 h-3.5 text-fg-muted" /><span className="flex-1">{words}</span>{end}<Chevron open={open} /></div>;
const LongSay = () => <p>Search is about four times faster now, and every page still works.</p>;
const LongList = () => <AppBubble><LongSay /><AppRow words={ROW} open><Scroll h={330}>{STEPS.slice(3).map((s, i) => <div key={i}><Line s={s} open={i === 8} />{i === 8 && <Opened />}</div>)}</Scroll></AppRow></AppBubble>;
const LongProblems = () => <AppBubble><LongSay /><AppRow words={ROW} open><div className="px-3 pb-2"><Line s={STEPS[5]} /><Line s={STEPS[11]} open /><Opened /><Fold g="check" words="30 steps that worked" /></div></AppRow></AppBubble>;
const LongKinds = () => <AppBubble><LongSay /><AppRow words={ROW} open><div className="px-3 pb-2"><Fold g="file" words="Read 3 files" /><Fold g="pencil" words="Edited 3 files" /><Fold g="terminal" words="Ran 26 commands" end={<Bad>2 failed</Bad>} open /><div className="ml-[22px] overflow-y-auto" style={{ maxHeight: 200 }}>{STEPS.filter((s) => s[0] === 'Bash').map((s, i) => <Line key={i} s={s} />)}</div></div></AppRow></AppBubble>;

/* ---- A whole long task, finished ---- */
const Final = () => <AppBubble><LongSay /><AppRow words="Ran 4 commands" /></AppBubble>;
const TaskFold = () => <><Strip><Icon name="check" className="w-3.5 h-3.5" />7 earlier messages, 32 steps<Chevron /></Strip><Final /></>;
const SAYS: Array<[string, number]> = [['I’ll look at how search works first.', 0], ['One test already fails with accents. Fixing that before changing anything else.', 1], ['That works. Now making the list quicker.', 1], ['The build broke because the menu still used the old search.', 0], ['Fixed the menu. Checking the rest of the site.', 0], ['Phone layout and long names are fine.', 0], ['Everything passes. Building the final copy.', 0]];
const TaskOutline = () => <><AppBubble><p className="text-xs text-fg-dim pb-1">How it got there</p>{SAYS.map(([w, f]) => <div key={w} className="flex items-center gap-2 h-7 text-[13px] text-fg-2"><Icon name="check" className="w-3.5 h-3.5 text-fg-muted" /><span className="flex-1 min-w-0 truncate">{w}</span>{!!f && <span className="whitespace-nowrap"><Bad>1 failed</Bad></span>}<span className="text-xs text-fg-dim whitespace-nowrap">4 steps</span><Chevron /></div>)}</AppBubble><Final /></>;
const Strip = ({ children }: { children: ReactNode }) => (
  <div className="in-view flex px-4 py-0.5"><div className="assistant-bubble bg-inset flex items-center gap-2 text-xs text-fg-dim" style={{ padding: '6px 12px', borderRadius: 'var(--radius-control)' }}>{children}</div></div>
);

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
const Mid = ({ grow }: { grow?: boolean }) => <><Quiet>Back</Quiet><span className={`text-xs text-fg-dim tabular-nums whitespace-nowrap ${grow ? 'flex-1 text-center' : 'px-1'}`}>2 of 3</span><Main>Next</Main></>;
const LONG_Q = 'How should we move the app to the new design without breaking what people already use?';
const QTop = () => <Bubble><Head icon="question" title={Q} actions={<Mid />} /><Rows opts={TRIM} on={1} /><Else /></Bubble>;
const QBar = () => <Bubble><div className="flex items-center gap-2 pb-2"><Mid grow /></div><p className="px-1.5 pb-2.5 text-sm font-semibold text-fg">{LONG_Q}</p><Rows opts={LONG} on={1} /><Else /></Bubble>;
const QBase = () => <Bubble><p className="px-1.5 pt-1 pb-2.5 text-sm font-semibold text-fg">{LONG_Q}</p><Rows opts={LONG} on={1} /><Else /><Foot><Mid grow /></Foot></Bubble>;
const QEntry = () => <Bubble><p className="px-1.5 pt-1 pb-2.5 text-sm font-semibold text-fg">{LONG_Q}</p><Rows opts={LONG} on={1} /><Foot><Nav name="back" /><Field>Something else…</Field><span className="text-xs text-fg-dim tabular-nums whitespace-nowrap">2 of 3</span><Main>Next</Main></Foot></Bubble>;

/* ---- Trust and sign in, without the empty space ---- */
const WAYS: Opt[] = [['My Claude plan', 'Pro, Max, Team or Enterprise'], ['Pay as you go', 'Anthropic Console account'], ['Another company', 'Bedrock, Foundry or Google']];
const Ways = ({ under }: { under?: boolean }) => <div className="rounded-control bg-canvas/70 p-1">{WAYS.map(([t, d]) => <div key={t} className="flex items-center gap-3 px-2.5 py-1.5"><div className={`flex-1 ${under ? '' : 'flex items-baseline gap-2.5'}`}><p className="text-[13px] font-medium text-fg whitespace-nowrap">{t}</p><p className="text-xs text-fg-dim whitespace-nowrap">{d}</p></div><Icon name="next" className="w-3.5 h-3.5 text-fg-muted" /></div>)}</div>;
const Path = () => <span className="font-mono text-xs text-fg-dim">~/projects/website</span>;
const SnugTrust = () => <Bubble fit><div className="flex items-center gap-2.5 pl-1.5"><Icon name="folder" className="w-[17px] h-[17px] text-accent" /><div className="flex-1 min-w-0 pr-2 sm:pr-5"><p className="text-sm font-semibold text-fg">Trust this folder?</p><p className="truncate"><Path /></p></div><No /><Yes /></div></Bubble>;
const StartSnug = () => <><SnugTrust /><Bubble fit><Head icon="person" title="How do you want to sign in?" /><Ways /></Bubble></>;
const StartStack = () => <><Bubble width={290}><Head icon="folder" title="Trust this folder?" /><p className="px-1.5 -mt-1.5"><Path /></p><p className="px-1.5 pt-1 text-xs text-fg-dim">Claude Code can read, change and run files here.</p><Foot><No grow /><Yes grow /></Foot></Bubble><Bubble width={290}><Head icon="person" title="How do you want to sign in?" /><Ways under /></Bubble></>;
const StartTiles = () => <><Bubble fit><Head icon="folder" title="Trust this folder?" actions={<span className="pl-6 flex gap-2"><No /><Yes /></span>} /><div className="rounded-control bg-canvas/70 px-3 py-2"><Path /><p className="text-xs text-fg-dim">Claude Code can read, change and run files here.</p></div></Bubble><Bubble width={500}><Head icon="person" title="How do you want to sign in?" /><div className="grid grid-cols-3 gap-2">{WAYS.map(([t, d]) => <div key={t} className="rounded-control bg-canvas/70 px-3 py-2"><p className="text-[13px] font-medium text-fg">{t}</p><p className="pt-0.5 text-xs text-fg-dim">{d}</p></div>)}</div></Bubble></>;

/* ---- Row styles for the opened list ---- */
const NOTE: Record<number, string> = { 4: '38 lines', 6: '+12 −4', 10: '+9 −2', 13: '+3 −3' };
const SECS = [2, 1, 1, 1, 1, 9, 1, 11, 6, 3, 1, 14, 1, 1, 15];
const CMDS: Record<number, string> = { 3: 'grep -rn "search(" src --include="*.ts" | sort', 5: 'npm test -- search', 7: 'npm test -- search', 8: 'npx tsc --noEmit && npm run lint', 9: 'node scripts/time-search.mjs --rows 5000', 11: 'npm run build 2>&1 | tail -5; du -sh dist', 12: 'grep -rn "old-search" src' };
const SHOWN = STEPS.map((s, i) => [s, i] as [Step, number]).slice(3, 13);
const Styled = ({ children, pad = 'px-3 pb-2' }: { children: ReactNode; pad?: string }) => <AppBubble><LongSay /><AppRow words={ROW} open><div className={`${pad} overflow-y-auto`} style={{ maxHeight: 360 }}>{children}</div></AppRow></AppBubble>;
const RowPanel = () => <Styled pad="px-1.5 pb-1.5"><div className="rounded-control bg-canvas/70 p-1">{SHOWN.map(([s, i]) => <div key={i} className={`px-2 ${i === 11 ? 'bg-accent/10' : ''}`} style={{ borderRadius: 'calc(var(--radius-control) - 4px)' }}><div className="py-0.5"><Line s={s} open={i === 11} /></div>{i === 11 && <div className="pb-1.5 ml-[22px] font-mono text-[11.5px] leading-[1.6]">{CHAIN.map((c, n) => <div key={c} className="flex gap-2 text-fg"><span className="text-fg-muted">{n + 1}</span>{c}</div>)}<div className="mt-1 text-fg-dim">error: Cannot find module ./old-search</div></div>}</div>)}</div></Styled>;
const RowRail = () => <Styled><div className="relative">
  <span className="absolute w-px bg-edge-strong" style={{ left: 10, top: 14, bottom: 14 }} />
  {SHOWN.map(([s, i]) => <div key={i} className="relative"><div className="flex items-center gap-2.5 h-[29px] text-xs text-fg-2"><span className="w-[21px] h-[21px] shrink-0 rounded-full border border-edge-strong bg-inset flex items-center justify-center" style={s[2] ? toneStyle('no', false) : undefined}><Icon name={s[2] ? 'cross' : GLYPH[s[0]]} className="w-3 h-3" /></span><span className="flex-1 min-w-0 truncate">{wordsOf(s)}</span>{!!s[2] && <span className="text-xs text-fg-dim">Failed</span>}<Chevron open={i === 11} /></div>{i === 11 && <div className="ml-[9px]"><Opened /></div>}</div>)}
</div></Styled>;
const RowResults = () => <Styled pad="pb-1">{SHOWN.map(([s, i]) => <div key={i} className="border-t border-edge-dim px-3"><div className="flex items-center gap-2 h-[29px] text-xs text-fg-2"><Icon name={GLYPH[s[0]]} className="w-3.5 h-3.5 text-fg-muted" /><span className="flex-1 min-w-0 truncate">{wordsOf(s)}</span>{s[2] ? <Bad>Failed</Bad> : <span className="text-fg-dim tabular-nums whitespace-nowrap">{NOTE[i] ?? `${SECS[i]}s`}</span>}<Chevron open={i === 11} /></div>{i === 11 && <div className="pb-1"><Opened /></div>}</div>)}</Styled>;
const RowCommand = () => <Styled>{SHOWN.map(([s, i]) => <div key={i}><div className="flex items-center gap-2 h-[26px] text-xs text-fg-2"><Icon name={GLYPH[s[0]]} className="w-3.5 h-3.5 text-fg-muted" /><span className="shrink-0 max-w-[60%] truncate">{wordsOf(s)}</span><span className="flex-1 min-w-0 truncate font-mono text-[11px] text-fg-muted">{CMDS[i] ?? 'src/'}</span>{!!s[2] && <Bad>Failed</Bad>}<Chevron open={i === 11} /></div>{i === 11 && <Opened />}</div>)}</Styled>;

/* ---- Reasoning as a step ---- */
const THOUGHT = 'The accents test failed before I touched anything, so that is an older bug. I should fix it first, otherwise I can’t tell whether my own change broke something.';
const Said = () => <p>One test already fails with accents. Fixing that before changing anything else.</p>;
const Thought = () => <div className="px-3 pb-2.5 pl-[34px] text-xs leading-relaxed text-fg-dim">{THOUGHT}</div>;
const ThinkRow = ({ open }: { open?: boolean }) => <div className="border border-edge rounded-lg overflow-hidden"><div className="flex items-center gap-1.5 px-3 py-1.5"><Icon name="thought" className="w-3.5 h-3.5 text-fg-dim" /><span className="text-fg-faint text-xs select-none">|</span><span className="text-xs text-fg-dim flex-1">Reasoning</span><Chevron open={open} /></div>{open && <Thought />}</div>;
const ThinkToday = () => <AppBubble><div className="mb-2 flex items-center gap-1 text-2xs text-fg-muted"><ChevronIcon className="w-3 h-3" expanded={false} /><span className="italic">Show reasoning</span></div><Said /><AppRow words="Ran 3 commands and edited a file — 1 failed" /></AppBubble>;
const ThinkCard = () => <><AppBubble><div className="mb-2.5"><ThinkRow /></div><Said /><AppRow words="Ran 3 commands and edited a file — 1 failed" /></AppBubble><AppBubble><div className="mb-2.5"><ThinkRow open /></div><Said /><AppRow words="Ran 3 commands and edited a file — 1 failed" /></AppBubble></>;
const ThinkList = () => <><AppBubble><Said /><AppRow words="Reasoned, ran 3 commands and edited a file — 1 failed" /></AppBubble><AppBubble><Said /><AppRow words="Reasoned, ran 3 commands and edited a file — 1 failed" open><div className="pb-1"><div className="flex items-center gap-2 h-6 px-3 text-xs text-fg-2"><Icon name="thought" className="w-3.5 h-3.5 text-fg-muted" /><span className="flex-1">Reasoning</span><Chevron open /></div><Thought /><div className="px-3 pb-1">{[5, 6, 7, 8].map((i) => <Line key={i} s={STEPS[i]} />)}</div></div></AppRow></AppBubble></>;

/* ---- The other cards, by the settled rules ---- */
const Well = ({ children }: { children: ReactNode }) => <div className="rounded-control bg-canvas/70 px-3 py-2 text-[13px] leading-relaxed text-fg-2">{children}</div>;
const Note = ({ children }: { children: ReactNode }) => <p className="px-1.5 pt-2 text-xs text-fg-dim">{children}</p>;
const MorePlan = () => <Bubble><Head icon="list" title="Go ahead with this plan?" /><Well><ol className="list-decimal pl-4"><li>Fix the test that already fails with accents</li><li>Build the search list once instead of on every key press</li><li>Check every page that uses search</li></ol></Well><Foot><Field>What to change?</Field><No /><StatusButton tone="yes" solid={false} menu>Yes</StatusButton></Foot></Bubble>;
const MoreHelper = () => <Bubble><Head icon="person" title="Let the Researcher help?" /><Well>Compare three ways to search recipes and say which is fastest.</Well><Note>Can read files in recipe-site. Cannot edit files or run commands.</Note><Foot><Quiet>Details <Chevron /></Quiet><Gap /><No /><Yes /></Foot></Bubble>;
const MoreOutside = () => <Bubble><Head icon="person" title="Hand this to Codex?" /><Well>Rewrite the recipe list so it loads faster.</Well><Note>Codex runs with its own settings. It may read, change or run things without asking.</Note><Foot><Gap /><No /><Yes /></Foot></Bubble>;
const MoreDelete = () => <Bubble><Head icon="terminal" title="Clear the old build?" /><Command text="rm -rf dist" /><Note><span className="font-medium text-fg">This permanently removes files.</span></Note><Foot><Gap /><No /><Yes /></Foot></Bubble>;
const MoreRunning = () => <AppBubble><p>Now checking that nothing else broke.</p><div className="mt-2 border border-edge rounded-lg"><div className="flex items-center gap-1.5 px-3 py-1.5 text-xs text-fg-dim"><span className="w-3.5 h-3.5 shrink-0 rounded-full border-2 border-edge-strong animate-spin" style={{ borderTopColor: 'var(--accent)' }} /><span className="text-fg-faint select-none">|</span><span className="flex-1">Run every test</span><span className="tabular-nums">12s</span><Chevron /></div></div></AppBubble>;
const MoreSaidNo = () => <AppBubble><p>I’ll leave the old build alone.</p><div className="mt-2 border border-edge rounded-lg"><div className="flex items-center gap-1.5 px-3 py-1.5 text-xs text-fg-dim"><Icon name="cross" className="w-3.5 h-3.5" /><span className="text-fg-faint select-none">|</span><span className="flex-1">Clear the old build</span><span>You said no</span><Chevron /></div></div></AppBubble>;
const Short = ({ first, last }: { first?: boolean; last?: boolean }) => <Bubble><p className="px-1.5 pt-1 pb-2.5 text-sm font-semibold text-fg">{Q}</p><Rows opts={TRIM} on={1} /><Foot>{!first && <Nav name="back" />}<Field>Something else…</Field><span className="text-xs text-fg-dim tabular-nums whitespace-nowrap">{last ? '3 of 3' : '1 of 3'}</span><Main>{last ? 'Send' : 'Next'}</Main></Foot></Bubble>;
const MoreShort = () => <><Short first /><Short last /></>;
const MoreSignIn = () => <Bubble><Head icon="person" title="How do you want to sign in?" /><Ways under /></Bubble>;

const VIEWS: Record<string, () => ReactNode> = {
  ...REST_VIEWS,
  'steps-rowpanel': RowPanel, 'steps-rowrail': RowRail, 'steps-rowresults': RowResults, 'steps-rowcommand': RowCommand, 'steps-thinktoday': ThinkToday, 'steps-thinkcard': ThinkCard, 'steps-thinklist': ThinkList,
  'more-plan': MorePlan, 'more-helper': MoreHelper, 'more-outside': MoreOutside, 'more-delete': MoreDelete, 'more-running': MoreRunning, 'more-saidno': MoreSaidNo, 'more-short': MoreShort, 'more-signin': MoreSignIn,
  'ask-count': () => <Ask aside="1 of 3" />, 'ask-menu': AskMenu, 'ask-no': AskNo, 'startup-colors': () => <Colors at="foot" />,
  'steps-list': LongList, 'steps-problems': LongProblems, 'steps-kinds': LongKinds, 'steps-fold': TaskFold, 'steps-outline': TaskOutline,
  'question-top': QTop, 'question-bar': QBar, 'question-base': QBase, 'question-entry': QEntry,
  'startup-snug': StartSnug, 'startup-stack': StartStack, 'startup-tiles': StartTiles,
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
  // The app's own row, opened, for the "today" picture.
  const openRow = new URLSearchParams(location.search).get('cards') === 'long-open';
  useEffect(() => {
    if (!openRow) return;
    const shown = (e: Element) => e.checkVisibility({ visibilityProperty: true, opacityProperty: true });
    const t = setInterval(() => {
      const row = [...document.querySelectorAll<HTMLElement>('.assistant-bubble button')].find((b) => /Ran \d+ commands/.test(b.textContent ?? '') && shown(b));
      if (row && row.parentElement?.childElementCount === 1) row.click();
    }, 150);
    return () => clearInterval(t);
  }, [openRow]);
  return host && View ? createPortal(<View />, host) : null;
}
