// Second set of proposed chat cards, built from the app's own pieces: Pill, Callout, Chip, BrailleSpinner, tapered-rule.
import { useEffect, useRef, type ReactNode } from 'react';
import BrailleSpinner from '../../../components/BrailleSpinner';
import { EyeIcon, CheckIcon, StoppedIcon } from '../../../components/Icons';
import MarkdownContent from '../../../components/MarkdownContent';
import { Callout } from '../../../components/ui/Callout';
import { Chip } from '../../../components/ui/Chip';
import { Pill } from '../../../components/ui/Pill';
import { SegmentedTabs } from '../../../components/ui/SegmentedTabs';
import { Change, Bubble, Chevron, Code, Command, Field, Foot, Head, Icon, StatusButton, WELL, type Glyph } from './card-parts';

const Rule = () => <div className="tapered-rule" style={{ margin: '0 10px' }} />;
const No = () => <StatusButton tone="no" solid={false} grow>No</StatusButton>;
const Yes = ({ menu }: { menu?: boolean }) => <StatusButton tone="yes" solid={false} grow menu={menu}>Yes</StatusButton>;
const Always = () => <StatusButton tone="always" solid={false} grow menu>Always allow</StatusButton>;
const PANEL = 'rounded-control bg-canvas/70';
const inner = { borderRadius: 'calc(var(--radius-control) - 4px)' };

/* ---- The opened list ---- */
type Row = [Glyph, ReactNode, string, ('danger' | 'neutral')?];
const B = ({ children }: { children: ReactNode }) => <span className="font-medium text-fg">{children}</span>;
const ROWS: Row[] = [
  ['terminal', 'Find everywhere search is used', '1s'], ['file', <>Read <B>header.ts</B></>, '38 lines'], ['terminal', 'Run the search tests', 'Failed', 'danger'],
  ['pencil', <>Edited <B>search.ts</B></>, '+12 −4'], ['terminal', 'Run the search tests again', '11s'], ['terminal', 'Check types and formatting', '6s'],
  ['terminal', 'Build the site and check its size', 'Failed', 'danger'], ['terminal', 'Find what still uses the old search', '1s'], ['pencil', <>Edited <B>menu.ts</B></>, '+3 −3'],
];
const PARTS = ['cd ~/recipe-site', 'npm run build 2>&1 | tail -5', 'du -sh dist'];
const Parts = () => <div className="font-mono text-[11.5px] leading-[1.7] text-fg">{PARTS.map((c, i) => <div key={c} className="flex gap-2.5"><span className="w-3 text-right text-fg-muted select-none">{i + 1}</span><span className="min-w-0 break-words"><Code text={c} lang="bash" /></span></div>)}</div>;
const ERR = 'Error: Cannot find module ./old-search\n    at build.js:14';
const Err = ({ children }: { children?: ReactNode }) => <Callout tone="danger" compact><span className="whitespace-pre-wrap font-mono text-[11.5px]">{ERR}</span>{children}</Callout>;
const FoldLine = ({ words, note }: { words: string; note: string }) => <div className="flex items-center gap-2 h-7 px-2.5 text-xs text-fg-2"><span className="flex-1">{words}</span><Pill>{note}</Pill><Chevron /></div>;
const AppBubble = ({ children }: { children: ReactNode }) => <div className="in-view flex justify-start px-4 py-0.5"><div className="assistant-bubble w-[85%] max-w-[85%] break-words rounded-2xl rounded-bl-sm bg-inset text-sm text-fg px-5 pt-4 pb-3">{children}</div></div>;
const Shell = ({ children }: { children: ReactNode }) => (
  <AppBubble><p>Search is about four times faster now, and every page still works.</p>
    <div className="mt-2 border border-edge rounded-lg overflow-hidden">
      <div className="flex items-center gap-1.5 px-3 py-1.5"><CheckIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" /><span aria-hidden="true" className="w-px h-3.5 bg-edge shrink-0" /><span className="text-xs text-fg-dim flex-1">Ran 26 commands and read 3 files (+1 more) — 2 failed</span><Chevron open /></div>
      {children}
    </div></AppBubble>
);
const Step = ({ r, pills, open }: { r: Row; pills: boolean; open?: boolean }) => <div className="flex items-center gap-2 h-7 text-xs text-fg-2"><Icon name={r[0]} className="w-3.5 h-3.5 text-fg-muted" /><span className="flex-1 min-w-0 truncate">{r[1]}</span>{(pills || r[3]) && <Pill tone={r[3] ?? 'neutral'}>{r[2]}</Pill>}<Chevron open={open} /></div>;
const Panel = ({ pills, open }: { pills: boolean; open: ReactNode }) => <Shell><div className="px-1.5 pb-1.5"><div className={`${PANEL} p-1`}>{ROWS.map((r, i) => <div key={i} className={`px-2 ${i === 6 ? 'bg-accent/10' : ''}`} style={inner}><Step r={r} pills={pills} open={i === 6} />{i === 6 && <div className="pb-2">{open}</div>}</div>)}</div></div></Shell>;
const LinesPanel = () => <Panel pills open={<><div className="pl-[22px] pb-2"><Parts /></div><Err /></>} />;
const LinesRuled = () => <Shell><div className="pb-1.5">{ROWS.map((r, i) => <div key={i}><Rule /><div className="px-3"><Step r={r} pills open={i === 6} /></div>{i === 6 && <div className="px-1.5 pb-1.5"><div className={`${WELL} p-2 space-y-2`}><Parts /><Err /></div></div>}</div>)}</div></Shell>;

/* ---- What a command shows when opened ---- */
const One = ({ children }: { children: ReactNode }) => <Shell><div className="px-1.5 pb-1.5"><div className={`${PANEL} p-1`}>{ROWS.slice(4, 6).map((r, i) => <div key={i} className="px-2"><Step r={r} pills /></div>)}<div className="px-2 bg-accent/10" style={inner}><Step r={ROWS[6]} pills open /><div className="pb-2 space-y-2">{children}</div></div><div className="px-2"><Step r={ROWS[7]} pills /></div></div></div></Shell>;
const CmdParts = () => <One><div className={`${WELL} px-2.5 py-2`}><Parts /></div><Err /><div className={WELL}><FoldLine words="Full output" note="48 lines" /></div></One>;
const CmdFirst = () => <One><Err /><div className={WELL}><FoldLine words="Command" note="3 parts" /><Rule /><FoldLine words="Full output" note="48 lines" /></div></One>;
const CmdTerminal = () => <One><div className={`${WELL} px-2.5 py-2 font-mono !text-[11.5px] leading-[1.7]`}><div className="flex gap-2"><span className="text-fg-muted">$</span><span className="min-w-0 break-words text-fg"><Code text={PARTS.join(' && ')} lang="bash" /></span><Icon name="copy" className="ml-auto w-3.5 h-3.5 text-fg-muted" /></div><div className="mt-1 text-fg-dim">vite v6.0.3 building for production…<br />✓ 214 files checked</div><div className="-mx-2.5 px-2.5 bg-destructive/10 text-fg whitespace-pre-wrap">{ERR}</div></div></One>;

/* ---- Risky commands ---- */
const KEY = 'cat ~/.ssh/id_ed25519';
const Slim = ({ children }: { children: ReactNode }) => <div className="pt-2"><Callout tone="danger" compact>{children}</Callout></div>;
const RiskNotice = () => <>
  <Bubble><Head icon="terminal" title="Clear the old build?" /><Command text="rm -rf dist" /><Slim>This permanently removes files.</Slim><Foot><Always /><No /><Yes /></Foot></Bubble>
  <Bubble><Head icon="terminal" title="Stopped before using a secret file" /><Command text={KEY} /><Slim>Full auto still stops here. This uses a file that holds passwords or keys.</Slim><Foot><No /><Yes /></Foot></Bubble></>;
const PillHead = ({ title, pill }: { title: string; pill: string }) => <Head icon="terminal" title={title} actions={<Pill tone="danger" className="mr-1">{pill}</Pill>} />;
const RiskPill = () => <>
  <Bubble><PillHead title="Clear the old build?" pill="Permanently removes files" /><Command text="rm -rf dist" /><Foot><Always /><No /><Yes /></Foot></Bubble>
  <Bubble><PillHead title="Show the sign-in key?" pill="Holds passwords or keys" /><Command text={KEY} /><Foot><No /><Yes /></Foot></Bubble></>;
const RiskBox = ({ title, note, cmd, always }: { title: string; note: string; cmd: string; always?: boolean }) => <Bubble><div className="border bg-destructive/10 border-destructive/50 p-2.5 rounded-control"><p className="text-sm font-semibold text-fg">{title}</p><p className="pt-0.5 pb-2 text-xs text-fg-2">{note}</p><Command text={cmd} /><Foot>{always && <Always />}<No /><Yes /></Foot></div></Bubble>;
const RiskTint = () => <><RiskBox title="Stopped before deleting files" note="This permanently removes files." cmd="rm -rf dist" always /><RiskBox title="Stopped before using a secret file" note="Full auto still stops here. This uses a file that holds passwords or keys." cmd={KEY} /></>;

/* ---- Handing work over ---- */
const TASK = 'Compare three ways to search the recipes: a plain filter, a prepared word list, and a small search library.\n\nTime each one on 5,000 recipes, check that accents still match, and say which is fastest and why. Do not change any files.';
const TASK2 = 'Rewrite src/list.ts so it only draws the recipes on screen.\n\nKeep the keyboard shortcuts and the empty message working. Run the list tests when you are done and tell me what you changed.';
const Task = ({ text }: { text: string }) => <div className={`${PANEL} px-3 py-2 text-[13px] leading-relaxed text-fg-2 whitespace-pre-wrap max-h-48 overflow-y-auto`}>{text}</div>;
const Chips = ({ items }: { items: string[] }) => <div className="flex gap-1.5 pt-2 overflow-hidden">{items.map((c) => <Chip key={c}>{c}</Chip>)}</div>;
const HandChips = () => <>
  <Bubble><Head icon="person" title="Hire the Researcher?" /><Task text={TASK} /><Chips items={['Reads files only', 'In recipe-site', 'Uses this chat’s model']} /><Foot><No /><Yes /></Foot></Bubble>
  <Bubble><Head icon="person" title="Ask Codex?" /><Task text={TASK2} /><div className="pt-2"><Callout tone="warning" compact>Codex uses its own settings. It may read, change or run things in recipe-site without asking.</Callout></div><Foot><No /><Yes /></Foot></Bubble></>;
const Fact = ({ name, children }: { name: string; children: ReactNode }) => <div className="flex gap-3 px-3 py-2 text-[13px] leading-relaxed"><span className="w-[52px] shrink-0 text-xs leading-[1.7] text-fg-dim">{name}</span><div className="min-w-0 text-fg-2 whitespace-pre-wrap">{children}</div></div>;
const HandFacts = () => <>
  <Bubble><Head icon="person" title="Hire the Researcher?" /><div className={PANEL}><Fact name="Task">{TASK}</Fact><Rule /><Fact name="Can">Read files in recipe-site</Fact><Rule /><Fact name="Can’t">Change files or run commands</Fact></div><Foot><No /><Yes /></Foot></Bubble>
  <Bubble><Head icon="person" title="Ask Codex?" /><div className={PANEL}><Fact name="Task">{TASK2}</Fact><Rule /><Fact name="Can">Read, change and run things in recipe-site without asking, using its own settings</Fact></div><Foot><No /><Yes /></Foot></Bubble></>;

/* ---- Plans ---- */
const PLAN = '### Make recipe search faster\n\nSearch rebuilds its whole list on every key press. I’ll build it once and keep it ready.\n\n**1. Fix what is already broken**\n- `search.ts`: accents stopped matching last month\n- Add a test so it can’t come back\n\n**2. Build the list once**\n- Prepare the word list when the page opens\n- Update it only when a recipe changes\n\n**3. Check the pages that use search**\n- Menu, home page, print page\n- Phone layout with very long names\n\n**Risks**\n- The first page load may be slightly slower';
const Plan = () => <MarkdownContent content={PLAN} />;
const PlanBar = ({ flat }: { flat?: boolean }) => <div className={`flex items-center gap-2 ${flat ? '' : 'pt-2.5'}`}><Field>What to change?</Field><StatusButton tone="no" solid={false} wide>No</StatusButton><StatusButton tone="yes" solid={false} menu>Yes</StatusButton></div>;
const PlanMessage = () => <><AppBubble><Plan /></AppBubble><Bubble><PlanBar flat /></Bubble></>;
const PlanCard = () => <Bubble width={540}><Head icon="list" title="Go ahead with this plan?" actions={<span className="h-7 px-2.5 rounded-control border border-edge-strong text-xs text-fg-2 inline-flex items-center">Open full size</span>} /><div className={`${PANEL} px-3 py-2 text-sm overflow-y-auto scroll-mask`} style={{ maxHeight: 300 }}><Plan /></div><PlanBar /></Bubble>;
const PlanMenu = () => <><Bubble><PlanBar flat /></Bubble><div className="layer-surface relative w-[270px] p-[5px] rounded-control" style={{ marginLeft: 230 }}>{['Yes, auto-accept edits', 'Yes, manually approve edits', 'Yes, clear context and auto-accept edits'].map((t, i) => <div key={t} className={`px-2.5 py-1.5 text-[13px] text-fg ${i ? '' : 'bg-inset'}`} style={inner}>{t}</div>)}</div></>;

/* ---- Rows and lists ---- */
const RowCard = ({ mark, words, end, children }: { mark: ReactNode; words: string; end: ReactNode; children?: ReactNode }) => <div className="mt-2 border border-edge rounded-lg overflow-hidden"><div className="flex items-center gap-1.5 px-3 py-1.5 text-xs">{mark}<span aria-hidden="true" className="w-px h-3.5 bg-edge shrink-0" /><span className="flex-1 font-medium text-fg-2">{words}</span>{end}<Chevron open={!!children} /></div>{children}</div>;
const Running = () => <AppBubble><p>Now checking that nothing else broke.</p><RowCard mark={<BrailleSpinner size="sm" />} words="Run every test" end={<Pill>12s</Pill>} /></AppBubble>;
const Stopped = <StoppedIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />;
const SaidNo = () => <><AppBubble><p>I’ll leave the old build alone.</p><RowCard mark={Stopped} words="Clear the old build" end={<Pill>You said no</Pill>} /></AppBubble><AppBubble><p>I’ll leave the old build alone.</p><RowCard mark={Stopped} words="Clear the old build" end={<Pill>You said no</Pill>}><div className="px-1.5 pb-1.5"><div className={`${WELL} px-2.5 py-2`}><div className="font-mono text-[11.5px]"><Code text="rm -rf dist" lang="bash" /></div></div><p className="px-2 pt-2 pb-1 text-xs text-fg-2">You wrote: “Keep it until Friday.”</p></div></RowCard></AppBubble></>;
const SignIn = () => <Bubble><Head icon="person" title="How do you want to sign in?" /><div className={`${PANEL} py-1`}>{[['My Claude plan', 'Pro, Max, Team or Enterprise'], ['Pay as you go', 'Anthropic Console account'], ['Another company', 'Bedrock, Foundry or Google']].map(([t, d], i) => <div key={t}>{!!i && <Rule />}<div className="flex items-center gap-3 px-3 py-2"><div className="flex-1"><p className="text-[13px] leading-snug font-medium text-fg">{t}</p><p className="text-xs leading-snug text-fg-dim">{d}</p></div><Icon name="next" className="w-3.5 h-3.5 text-fg-muted" /></div></div>)}</div></Bubble>;

/* ---- Line styles, second set: the error lives in the output ---- */
const OUT = ['vite v6.0.3 building for production…', 'transforming…', '✓ 214 files checked'];
const Output = ({ dim = 'text-fg-dim', bad = 'text-fg' }: { dim?: string; bad?: string }) => <div className="font-mono text-[11.5px] leading-[1.7]">{OUT.map((l) => <div key={l} className={dim}>{l}</div>)}<div className={`-mx-2.5 px-2.5 bg-destructive/15 whitespace-pre-wrap ${bad}`}>{ERR}</div></div>;
const SOFT = 'rounded-control bg-inset/70 border border-edge-dim overflow-hidden';
const OutFold = () => <><Rule /><FoldLine words="Full output" note="48 lines" /></>;
const Closed = ({ className = SOFT }: { className?: string }) => <div className={className}><div className="px-2.5 py-2"><Parts /></div><OutFold /></div>;
const LinesBoxes = () => <Shell><div className="px-1.5 pb-1.5 space-y-1">{ROWS.map((r, i) => <div key={i} className={`${PANEL} overflow-hidden`}><div className="px-2.5"><Step r={r} pills open={i === 6} /></div>{i === 6 && <><Rule /><div className="px-2.5 py-2"><Parts /></div><OutFold /></>}</div>)}</div></Shell>;
const LinesFade = () => <Shell><div className="px-1.5 pb-1.5"><div className={PANEL}>{ROWS.map((r, i) => <div key={i}>{!!i && <Rule />}<div className="px-2.5"><Step r={r} pills open={i === 6} />{i === 6 && <div className="pb-2"><Closed /></div>}</div></div>)}</div></div></Shell>;
const LinesTiles = () => <Shell><div className="px-1.5 pb-1.5"><div className={`${PANEL} p-1.5`}>{ROWS.map((r, i) => <div key={i}><div className="flex items-center gap-2.5 h-8 px-1 text-[13px] text-fg"><span className="w-[22px] h-[22px] shrink-0 rounded-md bg-accent/15 text-accent flex items-center justify-center"><Icon name={r[0]} className="w-3.5 h-3.5" /></span><span className="flex-1 min-w-0 truncate">{r[1]}</span>{r[3] ? <Pill tone="danger">{r[2]}</Pill> : <span className="text-xs text-fg-dim tabular-nums">{r[2]}</span>}<Chevron open={i === 6} /></div>{i === 6 && <div className="pl-[36px] pr-1 pb-2"><Closed /></div>}</div>)}</div></div></Shell>;
const SAY = ['Finished in 1 second', '38 lines', 'Stopped with an error', '12 lines added, 4 removed', 'Finished in 11 seconds', 'Finished in 6 seconds', 'Stopped with an error', 'Finished in 1 second', '3 lines added, 3 removed'];
const LinesTwo = () => <Shell><div className="px-1.5 pb-1.5"><div className={`${PANEL} p-1.5 overflow-hidden`} style={{ maxHeight: 420 }}>{ROWS.slice(1).map((r, i) => <div key={i}><div className="flex items-center gap-2.5 px-1 py-1"><Icon name={r[0]} className="w-4 h-4 text-fg-muted" /><div className="flex-1 min-w-0"><p className="text-[13px] leading-tight text-fg truncate">{r[1]}</p><p className="text-xs leading-tight pt-0.5 text-fg-dim">{SAY[i + 1]}</p></div>{r[3] && <Pill tone="danger">Failed</Pill>}<Chevron open={i === 5} /></div>{i === 5 && <div className="pl-[30px] pr-1 py-1"><Closed /></div>}</div>)}</div></div></Shell>;

/* ---- One opened command, with its output ---- */
const Opened = ({ children }: { children: ReactNode }) => <Shell><div className="px-1.5 pb-1.5"><div className={`${PANEL} px-2.5 py-1`}><Step r={ROWS[5]} pills /><Step r={ROWS[6]} pills open /><div className="pb-2">{children}</div><Step r={ROWS[7]} pills /></div></div></Shell>;
const OutHead = () => <div className="flex items-center gap-2 h-7 px-2.5 text-xs text-fg-2"><span className="flex-1">Full output</span><Pill>48 lines</Pill><Chevron open /></div>;
const LookSoft = () => <Opened><div className={SOFT}><div className="px-2.5 py-2"><Parts /></div><Rule /><OutHead /><div className="px-2.5 pb-2"><Output /></div></div></Opened>;
const DARK = { background: '#17141f', color: '#ece8f5' };
const LookDark = () => <Opened><div className="rounded-control overflow-hidden font-mono text-[11.5px] leading-[1.7]" style={DARK}><div className="px-3 pt-2.5 pb-2">{PARTS.map((c, i) => <div key={c} className="flex gap-2.5"><span className="opacity-40 select-none">{i + 1}</span><span>{c}</span></div>)}</div><div className="mx-3 h-px" style={{ background: 'linear-gradient(to right, transparent, #ffffff40 8%, #ffffff40 92%, transparent)' }} /><div className="flex items-center gap-2 h-7 px-3 font-sans text-xs"><span className="flex-1 opacity-80">Full output</span><span className="opacity-60">48 lines</span><span className="opacity-60"><Icon name="copy" className="w-3.5 h-3.5" /></span></div><div className="px-3 pb-2.5"><div className="opacity-60">{OUT.map((l) => <div key={l}>{l}</div>)}</div><div className="-mx-3 px-3 whitespace-pre-wrap" style={{ background: '#c9374a40' }}>{ERR}</div></div></div></Opened>;
const LookTabs = () => <Opened><div className={SOFT}><div className="flex items-center gap-2 px-1.5 pt-1.5"><SegmentedTabs tabs={[{ id: 'c', label: 'Command' }, { id: 'o', label: 'Full output' }]} value="o" onChange={() => {}} snug /><span className="ml-auto pr-1.5 text-fg-muted"><Icon name="copy" className="w-3.5 h-3.5" /></span></div><div className="px-2.5 py-2"><Output /></div></div></Opened>;

/* ---- Risky commands, second set ---- */
const SECRET = 'Full auto still stops here. This uses a file that holds passwords or keys.';
const Two = ({ card }: { card: (title: string, note: string, cmd: string, act: string, always: boolean) => ReactNode }) => <>{card('Clear the old build?', 'This permanently removes files.', 'rm -rf dist', 'Delete files', true)}{card('Stopped before using a secret file', SECRET, KEY, 'Use the file', false)}</>;
const Answer = ({ always }: { always: boolean }) => <Foot>{always && <Always />}<No /><Yes /></Foot>;
const Tile = () => <span className="w-9 h-9 shrink-0 rounded-control border bg-destructive/15 border-destructive/40 text-fg flex items-center justify-center"><Icon name="warning" className="w-[18px] h-[18px]" /></span>;
const Lines = ({ title, note }: { title: string; note: string }) => <div className="min-w-0 flex-1"><p className="text-sm leading-snug font-semibold text-fg">{title}</p><p className="text-xs leading-snug pt-0.5 text-fg-dim">{note}</p></div>;
const RiskTile = () => <Two card={(t, n, c, _a, w) => <Bubble key={t}><div className="flex items-center gap-2.5 pb-2.5"><Tile /><Lines title={t} note={n} /></div><Command text={c} /><Answer always={w} /></Bubble>} />;
const RiskBand = () => <Two card={(t, n, c, _a, w) => <Bubble key={t}><div className="flex items-center gap-2.5 px-3 py-2 mb-2 rounded-control border bg-destructive/15 border-destructive/40"><Icon name="warning" className="w-[18px] h-[18px] text-fg" /><Lines title={t} note={n} /></div><Command text={c} /><Answer always={w} /></Bubble>} />;
const RiskBlock = () => <Two card={(t, n, c, _a, w) => <Bubble key={t}><Head icon="terminal" title={t} /><div className="rounded-control border border-destructive/40 bg-destructive/15 overflow-hidden"><Command text={c} /><div className="flex items-center gap-2 px-3 py-1.5 text-xs text-fg"><Icon name="warning" className="w-3.5 h-3.5" />{n}</div></div><Answer always={w} /></Bubble>} />;
const RiskAction = () => <Two card={(t, n, c, a, w) => <Bubble key={t}><div className="pl-1.5 pb-2.5 pt-0.5"><Lines title={t} note={n} /></div><Command text={c} /><Foot>{w && <Always />}<button type="button" className="h-8 flex-1 rounded-control border border-edge-strong text-[13px] font-medium text-fg-2">No</button><button type="button" className="h-8 flex-1 rounded-control bg-destructive text-on-destructive text-[13px] font-medium">{a}</button></Foot></Bubble>} />;

/* ---- Corrected plan card and denied row ---- */
const PlanBox = () => {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { const t = setInterval(() => { if (ref.current) ref.current.scrollTop = 90; }, 100); return () => clearInterval(t); }, []);
  return <Bubble width={540}><Head icon="list" title="Go ahead with this plan?" /><div className={`${PANEL} overflow-hidden`}><div ref={ref} className="px-3 py-2 text-sm overflow-y-auto scroll-mask" style={{ height: 300 }}><Plan /></div></div><PlanBar /></Bubble>;
};
const Denied = () => { const p = <Pill tone="danger">Permission denied</Pill>; return <><AppBubble><p>I’ll leave the old build alone.</p><RowCard mark={Stopped} words="Clear the old build" end={p} /></AppBubble><AppBubble><p>I’ll leave the old build alone.</p><RowCard mark={Stopped} words="Clear the old build" end={p}><div className="px-1.5 pb-1.5"><div className={`${WELL} px-2.5 py-2`}><div className="font-mono text-[11.5px]"><Code text="rm -rf dist" lang="bash" /></div></div><p className="px-2 pt-2 pb-1 text-xs text-fg-2">You wrote: “Keep it until Friday.”</p></div></RowCard></AppBubble></>; };

/* ---- The opened step: output is one more line of the command ---- */
const OutLine = ({ open }: { open?: boolean }) => <div className="flex gap-2.5 text-fg-dim"><span className="w-3 flex items-center justify-end"><Chevron open={open} /></span><span>48 lines of output</span></div>;
const OpenStep = ({ out }: { out?: boolean }) => <div className="bg-inset/70 px-2.5 py-2 font-mono text-[11.5px] leading-[1.7]"><Parts /><OutLine open={out} />{out && <div className="pt-1 pl-[22px]"><div className="text-fg-dim">{OUT.map((l) => <div key={l}>{l}</div>)}</div><div className="-ml-[32px] pl-[32px] -mr-2.5 pr-2.5 bg-destructive/15 whitespace-pre-wrap text-fg">{ERR}</div></div>}</div>;
const StepBoxes = ({ rows, out }: { rows: number[]; out?: boolean }) => <Shell><div className="px-1.5 pb-1.5 space-y-1">{rows.map((n) => <div key={n} className={`${PANEL} overflow-hidden`}><div className="px-2.5"><Step r={ROWS[n]} pills open={n === 6} /></div>{n === 6 && <OpenStep out={out} />}</div>)}</div></Shell>;
const LineOut = () => <StepBoxes rows={[2, 3, 4, 5, 6, 7, 8]} />;
const LineOutOpen = () => <StepBoxes rows={[5, 6, 7]} out />;

/* ---- Risky cards beside the approved ordinary one ---- */
const Plain = () => <Bubble><Head icon="terminal" title="Build the app?" /><Command text="npm run build" /><Foot><Always /><No /><Yes /></Foot></Bubble>;
const Beside = ({ card }: { card: Parameters<typeof Two>[0]['card'] }) => <><Plain /><Two card={card} /></>;
const RedHead = ({ title, note }: { title: string; note: string }) => <div className="flex items-start gap-2 min-w-0"><Icon name="warning" className="w-[17px] h-[17px] mt-[1.5px] text-fg" /><Lines title={title} note={note} /></div>;
const RiskHead = () => <Beside card={(t, n, c, _a, w) => <Bubble key={t}><div className="px-3 py-2 mb-2.5 rounded-control border bg-destructive/15 border-destructive/40"><RedHead title={t} note={n} /></div><Command text={c} /><Answer always={w} /></Bubble>} />;
const RiskTop = () => <Beside card={(t, n, c, _a, w) => <Bubble key={t}><div className="px-4 py-2.5 mb-2.5 bg-destructive/20" style={{ margin: '-10px -10px 10px', borderRadius: 'calc(var(--radius-control) + 10px) calc(var(--radius-control) + 10px) 0 0' }}><RedHead title={t} note={n} /></div><Command text={c} /><Answer always={w} /></Bubble>} />;
const RiskLabel = () => <Beside card={(t, _n, c, _a, w) => <Bubble key={t}><PillHead title={w ? t : 'Show the sign-in key?'} pill={w ? 'Permanently removes files' : 'Holds passwords or keys'} /><Command text={c} /><Answer always={w} /></Bubble>} />;
const RiskWhole = () => <Beside card={(t, n, c, _a, w) => <Bubble key={t}><div className="bg-destructive/15 border border-destructive/40" style={{ margin: -10, padding: 9, borderRadius: 'calc(var(--radius-control) + 10px)', borderBottomLeftRadius: 6 }}><div className="pl-1.5 pb-2.5 pt-0.5"><RedHead title={t} note={n} /></div><Command text={c} /><Answer always={w} /></div></Bubble>} />;

/* ---- Something that costs money ---- */
const WISH = 'A quiet mountain valley at sunset, purple hills and a low orange sun';
const ForChat = () => <StatusButton tone="always" solid={false} grow>Allow for this chat</StatusButton>;
const Wish = () => <div className={`${PANEL} px-3 py-2 text-[13px] leading-relaxed text-fg`}>{WISH}</div>;
const Maker = () => <span className="inline-flex items-center gap-1.5 text-fg">Nano Banana 2.1, from Google <Chevron /></span>;
const MoneyRow = ({ k, children }: { k: string; children: ReactNode }) => <div className="flex gap-3 px-3 py-1.5 text-[13px] leading-snug"><span className="w-[68px] shrink-0 text-fg-dim">{k}</span><span className="min-w-0 flex-1 text-fg">{children}</span></div>;
const MoneyFacts = () => <Bubble><Head icon="palette" title="Make this picture?" /><div className={`${PANEL} py-1`}><MoneyRow k="Picture">{WISH}</MoneyRow><Rule /><MoneyRow k="Made by"><Maker /></MoneyRow><Rule /><MoneyRow k="Cost">About $0.03, charged to your Google account</MoneyRow><Rule /><MoneyRow k="Limit">Up to $5.00 if you allow it for this chat</MoneyRow></div><Foot><ForChat /><No /><Yes /></Foot></Bubble>;
const MoneyLabel = () => <Bubble><Head icon="palette" title="Make this picture?" actions={<Pill tone="warning" className="mr-1">About $0.03</Pill>} /><Wish /><div className="flex flex-wrap items-center justify-between gap-x-3 px-1.5 pt-2 text-xs text-fg-dim [&>span]:whitespace-nowrap"><Maker /><span>Charged to Google, $5.00 chat limit</span></div><Foot><ForChat /><No /><Yes /></Foot></Bubble>;
const MoneyButton = () => <Bubble><Head icon="palette" title="Make this picture?" /><Wish /><div className="flex flex-wrap items-center justify-between gap-x-3 px-1.5 pt-2 text-xs text-fg-dim [&>span]:whitespace-nowrap"><Maker /><span>Charged to Google, $5.00 chat limit</span></div><Foot><ForChat /><No /><StatusButton tone="yes" solid={false} grow>Yes, about $0.03</StatusButton></Foot></Bubble>;

/* ---- The approved step box, with output as one more line ---- */
const PlainStep = ({ out }: { out?: boolean }) => <><Rule /><div className="px-2.5 py-2 font-mono text-[11.5px] leading-[1.7]"><Parts /><OutLine open={out} />{out && <div className="pl-[22px]"><div className="text-fg-dim">{OUT.map((l) => <div key={l}>{l}</div>)}</div><div className="-ml-[32px] pl-[32px] -mr-2.5 pr-2.5 bg-destructive/15 whitespace-pre-wrap text-fg">{ERR}</div></div>}</div></>;
const PlainBoxes = ({ rows, out }: { rows: Row[]; out?: boolean }) => <Shell><div className="px-1.5 pb-1.5 space-y-1">{rows.map((r) => <div key={ROWS.indexOf(r)} className={`${PANEL} overflow-hidden`}><div className="px-2.5"><Step r={r} pills open={r === ROWS[6]} /></div>{r === ROWS[6] && <PlainStep out={out} />}</div>)}</div></Shell>;

/* ---- Warning marks drawn like the app's status icons: a 1.5 outline around a 2.0 mark ---- */
type Mark = 'triangle' | 'circle' | 'shield';
const OUTLINE: Record<Mark, ReactNode> = {
  triangle: <path d="M10.27 4.5L3 17.1A2 2 0 004.73 20h14.54A2 2 0 0021 17.1L13.73 4.5a2 2 0 00-3.46 0z" />,
  circle: <circle cx="12" cy="12" r="9" />,
  shield: <path d="M12 3.2l7.5 2.7v5.4c0 4.4-3.1 7.9-7.5 9.5-4.4-1.6-7.5-5.1-7.5-9.5V5.9z" />,
};
const MARK_Y: Record<Mark, number> = { triangle: 9.2, circle: 7.6, shield: 7.6 };
const WarnMark = ({ mark }: { mark: Mark }) => <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinejoin="round" className="w-[17px] h-[17px] shrink-0 text-fg" aria-hidden="true">{OUTLINE[mark]}<path d={`M12 ${MARK_Y[mark]}v4.6`} strokeWidth={2} strokeLinecap="round" /><circle cx="12" cy={MARK_Y[mark] + 7.8} r="1.1" fill="currentColor" stroke="none" /></svg>;
const Danger = ({ mark = 'triangle', title, note, children }: { mark?: Mark; title: string; note: string; children: ReactNode }) => (
  <Bubble><div className="bg-destructive/15 border border-destructive/40" style={{ margin: -10, padding: 9, borderRadius: 'calc(var(--radius-control) + 10px)', borderBottomLeftRadius: 6 }}>
    <div className="px-1.5 pt-0.5 pb-2.5"><div className="flex items-start gap-2"><span className="h-5 flex items-center"><WarnMark mark={mark} /></span><p className="text-sm leading-5 font-semibold text-fg">{title}</p></div><p className="pt-1 text-xs leading-snug text-fg-2">{note}</p></div>
    {children}</div></Bubble>
);
const Marked = ({ mark }: { mark: Mark }) => <Beside card={(t, n, c, _a, w) => <Danger key={t} mark={mark} title={t} note={n}><Command text={c} /><Answer always={w} /></Danger>} />;

/* ---- The special cards that had no new design ---- */
const Say = ({ children }: { children: ReactNode }) => <div className={`${PANEL} px-3 py-2 text-[13px] leading-relaxed text-fg`}>{children}</div>;
const Small = ({ children }: { children: ReactNode }) => <span className="block pt-0.5 text-xs leading-snug text-fg-dim">{children}</span>;
const LastConfirm = () => <Danger title="Always allow pushing to master?" note="This can change published code, and you won’t be asked again in this project."><Command text="git push origin master" /><p className="px-1.5 pt-2 text-xs leading-snug text-fg-2">Doesn’t cover deleting or force-pushing the branch, or this command chained onto another one.</p><Foot><StatusButton tone="yes" solid={false} grow>Just this once</StatusButton><StatusButton tone="always" solid={false} grow>Always allow</StatusButton></Foot></Danger>;
const LastOutside = () => <Danger title="Stopped before editing outside this project" note="Full auto still stops here. This file is outside the session’s working folder."><Change file="todo.md" where="~/notes" lines={[['-', 4, 'Buy flour'], ['+', 4, 'Buy flour and yeast']]} /><Foot><StatusButton tone="always" solid={false} grow>Allow for this session</StatusButton><No /><Yes /></Foot></Danger>;
const LastPassword = () => <Danger title="Enter your computer password" note="To run this with full control of your computer:"><Command text="sudo systemctl restart example" /><Foot><span className="h-8 flex-1 min-w-0 rounded-control bg-canvas px-3 text-[13px] text-fg-muted flex items-center justify-between">Password<EyeIcon className="w-4 h-4" /></span><StatusButton tone="yes" solid={false}>Confirm</StatusButton></Foot></Danger>;
const LastLoop = () => <Bubble><Head icon="question" title="Keep going?" /><Say>The assistant is repeating the same step.</Say><Foot><No /><Yes /></Foot></Bubble>;
const LastSite = () => <Bubble><Head icon="search" title="Visit python.org?" /><Say>www.python.org/downloads/release<Small>Yes covers this website for the rest of this chat. Always allow covers it in this project.</Small></Say><Foot><StatusButton tone="always" solid={false} grow>Always allow</StatusButton><No /><Yes /></Foot></Bubble>;
const LastComments = () => <Bubble><Head icon="file" title="Read your comments on roundup.md?" /><Say>This file is outside this chat’s project.<Small>Allow for this chat covers comments on any outside file until the chat ends.</Small></Say><Foot><ForChat /><No /><Yes /></Foot></Bubble>;
const LastLimit = () => <Bubble><Head icon="palette" title="Spending limit reached" /><div className={`${PANEL} py-1`}><MoneyRow k="Spent">This chat has reached its $5 limit for pictures, videos and sound</MoneyRow><Rule /><MoneyRow k="Raise to"><span className="inline-flex items-center gap-1.5">$10 <Chevron /></span></MoneyRow></div><Foot><StatusButton tone="no" solid={false} grow>Stop</StatusButton><StatusButton tone="yes" solid={false} grow>Raise limit and continue</StatusButton></Foot></Bubble>;

/* ---- One rule for every card: title, why, the thing itself, buttons ---- */
const Why = ({ children }: { children: ReactNode }) => <p className="px-1.5 -mt-1.5 pb-2.5 text-xs leading-snug text-fg-2">{children}</p>;
const Thing = ({ children }: { children: ReactNode }) => <div className={`${WELL} px-3 py-2 text-[13px] text-fg break-all`}>{children}</div>;
const RuleConfirm = () => <Danger title="Always allow pushing to master?" note="This can change published code, and you won’t be asked again in this project. Deleting the branch, force-pushing and joined-up commands will still ask."><Command text="git push origin master" /><Foot><StatusButton tone="always" solid={false} grow>Always allow</StatusButton><StatusButton tone="yes" solid={false} grow>Just this once</StatusButton></Foot></Danger>;
const RuleLoop = () => <Bubble><Head icon="question" title="Keep going?" /><Why>The assistant appears to have repeated itself and may be stuck in a loop.</Why><Command text="npm test" /><Foot><No /><Yes /></Foot></Bubble>;
const RuleSite = () => <Bubble><Head icon="search" title="Visit python.org?" /><Why>Yes covers this website for the rest of this chat. Always allow covers it in this project.</Why><Thing>www.python.org/downloads/release</Thing><Foot><StatusButton tone="always" solid={false} grow>Always allow</StatusButton><No /><Yes /></Foot></Bubble>;
const RuleComments = () => <Bubble><Head icon="file" title="Read your comments on this file?" /><Why>It is outside this chat’s project. Allow for this chat covers comments on any outside file until the chat ends.</Why><Thing>~/notes/roundup.md</Thing><Foot><ForChat /><No /><Yes /></Foot></Bubble>;
const RuleLimit = () => <Bubble><Head icon="palette" title="Spending limit reached" /><Why>This chat has reached its $5 limit for pictures, videos and sound.</Why><div className={`${PANEL} py-1`}><MoneyRow k="Raise to"><span className="inline-flex items-center gap-1.5">$10 <Chevron /></span></MoneyRow></div><Foot><StatusButton tone="no" solid={false} grow>Stop</StatusButton><StatusButton tone="yes" solid={false} grow>Raise limit and continue</StatusButton></Foot></Bubble>;
const RuleTrust = () => <Bubble><Head icon="folder" title="Trust this folder?" actions={<span className="flex gap-2"><StatusButton tone="no" solid={false} wide>No</StatusButton><StatusButton tone="yes" solid={false} wide>Yes</StatusButton></span>} /><Why>Claude Code can read, change and run files here.</Why><Thing>~/projects/recipe-site</Thing></Bubble>;

/* ---- Output as a remark line under the command ---- */
const HashLine = ({ open }: { open?: boolean }) => <div className="flex gap-2.5 text-fg-dim"><span className="w-3 text-right select-none">#</span><span className="inline-flex items-center gap-1.5">48 lines of output <Chevron open={open} /></span></div>;
const Hash = ({ rows, out }: { rows: Row[]; out?: boolean }) => <Shell><div className="px-1.5 pb-1.5 space-y-1">{rows.map((r) => <div key={ROWS.indexOf(r)} className={`${PANEL} overflow-hidden`}><div className="px-2.5"><Step r={r} pills open={r === ROWS[6]} /></div>{r === ROWS[6] && <><Rule /><div className="px-2.5 py-2 font-mono text-[11.5px] leading-[1.7]"><Parts /><HashLine open={out} />{out && <div className="pl-[22px]"><div className="text-fg-dim">{OUT.map((l) => <div key={l}>{l}</div>)}</div><div className="-ml-[32px] pl-[32px] -mr-2.5 pr-2.5 bg-destructive/15 whitespace-pre-wrap text-fg">{ERR}</div></div>}</div></>}</div>)}</div></Shell>;

/* ---- Deletes and replaced files in the closed row, and the way back ---- */
const Summary = ({ words, end, children, said = 'The recipes are tidied up.' }: { said?: string; words: string; end?: ReactNode; children?: ReactNode }) => <AppBubble><p>{said}</p><div className="mt-2 border border-edge rounded-lg overflow-hidden"><div className="flex items-center gap-1.5 px-3 py-1.5"><CheckIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" /><span aria-hidden="true" className="w-px h-3.5 bg-edge shrink-0" /><span className="text-xs text-fg-dim flex-1">{words}</span>{end}<Chevron open={!!children} /></div>{children}</div></AppBubble>;
const RowToday = () => <Summary words="Read 2 files and edited a file (+2 more)" />;
const RowWords = () => <Summary words="Deleted 1 file, replaced 1 file and edited 1 file (+1 more)" />;
const RowPills = () => <Summary words="Read 2 files and edited a file (+2 more)" end={<span className="flex gap-1"><Pill tone="danger">1 deleted</Pill><Pill tone="warning">1 replaced</Pill></span>} />;
const SOUP: Row[] = [['file', <>Read <B>soup.md</B></>, '42 lines'], ['pencil', <>Replaced <B>soup.md</B></>, '+18 −31'], ['terminal', <>Deleted <B>old-soup.md</B></>, '1s']];
const SoupDiff = () => <div className="font-mono text-[11.5px] leading-[1.7] pb-1">{[['−', 'Simmer for 20 minutes.', 'bg-red-500/15'], ['+', 'Simmer for 40 minutes, stirring often.', 'bg-green-500/15'], ['+', 'Add the cream last.', 'bg-green-500/15']].map(([k, t, c]) => <div key={t} className={`flex gap-2.5 px-2.5 text-fg ${c}`}><span className="w-3 text-right text-fg-dim">{k}</span>{t}</div>)}</div>;
const Little = ({ icon, children }: { icon: Glyph; children: ReactNode }) => <span className="h-7 px-2.5 rounded-control border border-edge-strong text-xs text-fg-2 inline-flex items-center gap-1.5"><Icon name={icon} className="w-3.5 h-3.5" />{children}</span>;
const BackList = ({ on }: { on: 'step' | 'row' }) => <Summary words="Deleted 1 file, replaced 1 file and read 1 file"><div className="px-1.5 pb-1.5 space-y-1">{SOUP.map((r, i) => <div key={i} className={`${PANEL} overflow-hidden`}><div className="px-2.5 flex items-center gap-2"><div className="flex-1 min-w-0"><Step r={r} pills open={i === 1 && on === 'step'} /></div>{i === 1 && on === 'row' && <Icon name="history" className="w-4 h-4 text-fg-2" />}</div>{i === 1 && on === 'step' && <><Rule /><div className="pt-1.5"><SoupDiff /><div className="flex gap-2 px-2.5 pt-1 pb-2"><Little icon="file">Open</Little><Little icon="history">Earlier versions</Little></div></div></>}</div>)}</div></Summary>;

/* ---- Earlier picks redrawn in the settled style ---- */
const FinalMenu = () => <><Plain /><div className="layer-surface relative w-[270px] p-[5px] rounded-control" style={{ marginLeft: 26, marginTop: -8 }}>{[['Always, this command', 'npm run build'], ['Always, any project script', 'npm run …']].map(([t, c], i) => <div key={t} className={`px-2.5 py-1.5 ${i ? '' : 'bg-inset'}`} style={inner}><p className="text-[13px] text-fg">{t}</p><p className="font-mono text-xs text-fg-dim">{c}</p></div>)}</div></>;
const FinalCount = () => <Bubble><Head icon="pencil" title="Change the page title?" aside="1 of 3" /><Change file="Header.tsx" where="src/components" lines={[[' ', 11, '<header className="top">'], ['-', 12, '  <h1>Home</h1>'], ['+', 12, '  <h1>Welcome back</h1>'], [' ', 13, '</header>']]} /><Foot><StatusButton tone="always" solid={false} grow>Allow edits in this chat</StatusButton><No /><Yes /></Foot></Bubble>;
const FinalThink = () => <Summary said="One test already fails with accents. Fixing that first." words="Reasoned, ran 3 commands and edited a file — 1 failed"><div className="px-1.5 pb-1.5 space-y-1"><div className={`${PANEL} overflow-hidden`}><div className="px-2.5 flex items-center gap-2 h-7 text-xs text-fg-2"><Icon name="thought" className="w-3.5 h-3.5 text-fg-muted" /><span className="flex-1">Reasoning</span><Chevron open /></div><Rule /><p className="px-2.5 py-2 text-xs leading-relaxed text-fg-2">The accents test failed before I touched anything, so that is an older bug. I should fix it first, otherwise I can’t tell whether my own change broke something.</p></div>{ROWS.slice(2, 6).map((r, i) => <div key={i} className={`${PANEL} px-2.5`}><Step r={r} pills /></div>)}</div></Summary>;

export const REST_VIEWS: Record<string, () => ReactNode> = {
  'more-finalmenu': FinalMenu, 'more-finalcount': FinalCount, 'steps-finalthink': FinalThink,
  'more-ruleconfirm': RuleConfirm, 'more-ruleloop': RuleLoop, 'more-rulesite': RuleSite, 'more-rulecomments': RuleComments, 'more-rulelimit': RuleLimit, 'more-ruletrust': RuleTrust,
  'steps-hash': () => <Hash rows={ROWS} />, 'steps-hashopen': () => <Hash rows={ROWS.slice(4, 8)} out />,
  'steps-rowtoday': RowToday, 'steps-rowwords': RowWords, 'steps-rowpills': RowPills, 'steps-backstep': () => <BackList on="step" />, 'steps-backrow': () => <BackList on="row" />,
  'steps-outplain': () => <PlainBoxes rows={ROWS} />, 'steps-outplainopen': () => <PlainBoxes rows={ROWS.slice(4, 8)} out />,
  'more-icontriangle': () => <Marked mark="triangle" />, 'more-iconcircle': () => <Marked mark="circle" />, 'more-iconshield': () => <Marked mark="shield" />,
  'more-lastconfirm': LastConfirm, 'more-lastoutside': LastOutside, 'more-lastpassword': LastPassword, 'more-lastloop': LastLoop, 'more-lastsite': LastSite, 'more-lastcomments': LastComments, 'more-lastlimit': LastLimit,
  'steps-outrow': LineOut, 'steps-outrowopen': LineOutOpen, 'more-riskhead': RiskHead, 'more-risktop': RiskTop, 'more-risklabel': RiskLabel, 'more-riskwhole': RiskWhole,
  'more-moneyfacts': MoneyFacts, 'more-moneylabel': MoneyLabel, 'more-moneybutton': MoneyButton,
  'steps-lineboxes': LinesBoxes, 'steps-linefade': LinesFade, 'steps-linetiles': LinesTiles, 'steps-linetwo': LinesTwo,
  'steps-looksoft': LookSoft, 'steps-lookdark': LookDark, 'steps-looktabs': LookTabs,
  'more-risktile': RiskTile, 'more-riskband': RiskBand, 'more-riskblock': RiskBlock, 'more-riskaction': RiskAction, 'more-planbox': PlanBox, 'more-denied': Denied,
  'steps-linespanel': LinesPanel, 'steps-linesruled': LinesRuled, 'steps-cmdparts': CmdParts, 'steps-cmdfirst': CmdFirst, 'steps-cmdterminal': CmdTerminal,
  'more-risknotice': RiskNotice, 'more-riskpill': RiskPill, 'more-risktint': RiskTint, 'more-handchips': HandChips, 'more-handfacts': HandFacts,
  'more-planmessage': PlanMessage, 'more-plancard': PlanCard, 'more-planmenu': PlanMenu, 'more-running2': Running, 'more-saidno2': SaidNo, 'more-signin2': SignIn,
};
