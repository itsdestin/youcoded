// Second set of proposed chat cards, built from the app's own pieces: Pill, Callout, Chip, BrailleSpinner, tapered-rule.
import type { ReactNode } from 'react';
import BrailleSpinner from '../../../components/BrailleSpinner';
import { CheckIcon, StoppedIcon } from '../../../components/Icons';
import MarkdownContent from '../../../components/MarkdownContent';
import { Callout } from '../../../components/ui/Callout';
import { Chip } from '../../../components/ui/Chip';
import { Pill } from '../../../components/ui/Pill';
import { Bubble, Chevron, Code, Command, Field, Foot, Head, Icon, StatusButton, WELL, type Glyph } from './card-parts';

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

export const REST_VIEWS: Record<string, () => ReactNode> = {
  'steps-linespanel': LinesPanel, 'steps-linesruled': LinesRuled, 'steps-cmdparts': CmdParts, 'steps-cmdfirst': CmdFirst, 'steps-cmdterminal': CmdTerminal,
  'more-risknotice': RiskNotice, 'more-riskpill': RiskPill, 'more-risktint': RiskTint, 'more-handchips': HandChips, 'more-handfacts': HandFacts,
  'more-planmessage': PlanMessage, 'more-plancard': PlanCard, 'more-planmenu': PlanMenu, 'more-running2': Running, 'more-saidno2': SaidNo, 'more-signin2': SignIn,
};
