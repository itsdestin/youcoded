import React, { useState } from 'react';
import { Dialog, SettingRow, SegmentedTabs, Callout, Button, SectionLabel, FoldRow, ErrorState } from './ui';
import { EveryProjectFile, FileRow, SkippedImports, folderOf, ruleWhen } from './SessionContextFiles';
import { ContextEditorOverlay } from './project-view/ContextEditorOverlay';
import { getCapabilities, isRemoteMode } from '../platform';
import { featureWorks } from '../feature-gate';
import { UnifiedDiff } from './diff/UnifiedDiff';
import MarkdownContent from './MarkdownContent';
import { useOpenFilepath } from '../hooks/useOpenFilepath';
import { OPEN_ASSISTANTS_EVENT, requestAssistantEdit } from './open-assistants';
import type { SessionContext, SessionContextSkill } from '../state/chat-types';
import type { SessionContextFile } from '../../shared/types';
import type { ProjectInstructionSummary } from '../../shared/project-instruction-summary';
import { wasTrimmed, useSessionContextText } from './session-context-facts';

// SessionContextPopup — "What the assistant was given": what this chat started
// with, and what did not fit. Deliberate:
//  · The title never says "context": the other Context popup means how full the
//    window is now.
//  · It never opens by itself; the strip above the conversation is the only way in.
//  · Tabs sort by where a thing applies (Overview / Global / Project), not by kind.
//  · No footer and no Assistant settings row.

interface Props {
  open: boolean;
  onClose: () => void;
  /** The session's starting context (from SessionChatState.sessionContext). */
  context: SessionContext | null;
  /** Session id — Open resolves paths against this session's cwd. */
  sessionId: string;
}


/** Dot + neutral text is the app's badge shape: colour never carries meaning alone. */
function Dot({ ok }: { ok: boolean }) {
  return <span className={`inline-block w-1.5 h-1.5 rounded-full shrink-0 ${ok ? 'bg-green-400' : 'bg-amber-700'}`} aria-hidden />;
}

/** A context window as its NAMEPLATE ("1M", "200k"). Same thresholds as
 *  StatusBar's formatTokens, but thousands round to whole and millions drop ".0". */
function windowLabel(tokens?: number | null): string {
  if (!tokens) return 'unknown';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens);
}

// Both separators: a native chat on Windows reports `C:\\Users\\…` paths.
const basename = (p: string) => p.split(/[\\/]/).slice(-1)[0];
/** The folder a rules file applies to. Not simply its parent: `.agents/rules/<name>.md`
 *  belongs to the folder holding `.agents`. */
function ruleFolder(filePath: string): string[] {
  const parts = filePath.split(/[\\/]/).slice(0, -1);
  const n = parts.length;
  return n >= 2 && parts[n - 1] === 'rules' && /^[._]agents?$/.test(parts[n - 2]) ? parts.slice(0, -2) : parts;
}
/** A folder name, not the full path, which overflows the card on a phone. */
function instructionLabel(filePath: string, isNearest: boolean): string {
  if (isNearest) return 'Read before every chat in this project';
  const folder = ruleFolder(filePath).slice(-1)[0];
  return folder && !/^[A-Za-z]:$/.test(folder) ? `From the “${folder}” folder` : 'From the top-level folder';
}
/** "Shortened · CLAUDE.md" for one file; "2 files shortened · AGENTS.md, CLAUDE.md" for more. */
function shortenedSummary(files: ReadonlyArray<{ path: string; truncated: boolean }>): string {
  const cut = files.filter(f => f.truncated).map(f => basename(f.path));
  return cut.length === 1 ? `Shortened · ${cut[0]}` : `${cut.length} files shortened · ${cut.join(', ')}`;
}
const countLines = (s: string) => s.split('\n').filter((l) => l.trim() !== '').length;
const linesLabel = (n: number) => `${n} line${n === 1 ? '' : 's'}`;

/** Plain-English blurbs for the app's own tools: registry descriptions are written for the model. */
const TOOL_BLURBS: Record<string, string> = {
  Read: 'Opens a file and reads what is in it.',
  Write: 'Creates a new file, or replaces one that already exists.',
  Edit: 'Changes part of a file and leaves the rest alone.',
  Bash: 'Runs a command on your device, the way a terminal does.',
  Glob: 'Finds files by name — every file ending in .md, say.',
  Grep: 'Searches inside files for a word or phrase.',
  TodoWrite: 'Keeps a checklist of what it is working on.',
  WebFetch: 'Opens a web page and reads it.',
  WebSearch: 'Searches the web.',
  Task: 'Hands a piece of work to a specialist that works on its own.',
  Skill: 'Loads a set of step-by-step instructions you have installed.',
  AskUserQuestion: 'Stops and asks you a question when it needs a decision.',
  ExitPlanMode: 'Shows you its plan to approve before it changes anything.',
  BashOutput: 'Checks on a command still running in the background.',
  KillShell: 'Stops a command running in the background.',
  SendUserFile: 'Hands you a finished file.',
  SendUserLink: 'Hands you a finished web link.',
  ProposeAutomation: 'Suggests a job that runs by itself. Nothing runs until you turn it on.',
  NotifyUser: 'Sends you a notification.',
  ReadFileComments: 'Reads the comments on a file.',
  AddComment: 'Adds a comment to a file.',
  ReplyToComment: 'Replies to a comment on a file.',
  ResolveComment: 'Marks a comment as resolved.',
  ReopenComment: 'Reopens a resolved comment.',
  MoveComment: 'Moves a comment to another part of a file.',
  ModelSearch: 'Looks up which models a specialist can run on.',
  AskAgent: 'Hands a task to another coding agent installed on your computer.',
  BrowserNavigate: 'Opens a web page in the browser.',
  BrowserHistory: 'Goes back or forward in the browser.',
  BrowserZoom: 'Zooms a web page in or out.',
  BrowserSnapshot: 'Reads what is on the web page.',
  BrowserAct: 'Clicks and types on a web page.',
  BrowserScreenshot: 'Takes a picture of the web page.',
  BrowserTabs: 'Lists, switches and closes its browser tabs.',
  BrowserWait: 'Waits for a web page to change.',
  BrowserAskUser: 'Asks you to do a step in the browser, such as signing in.',
  make_picture: 'Makes a picture. This can cost money.',
  make_sound: 'Makes spoken audio. This can cost money.',
  make_video: 'Makes a video. This can cost money.',
  MakeDocument: 'Makes a spreadsheet, Word document or PDF.',
};

// Built-in tools only: an add-on's tools are listed by name under the add-on's own row.
const toolBlurb = (name: string): string => TOOL_BLURBS[name] ?? 'An action the assistant can take in this chat.';

const MD_SCALE = `text-2xs text-fg-2
  [&_h1]:text-sm [&_h2]:text-xs [&_h3]:text-2xs [&_h4]:text-2xs
  [&_h1]:mt-0 [&_h2]:mt-2 [&_h3]:mt-2
  [&_p]:text-2xs [&_li]:text-2xs [&_code]:text-2xs [&_pre]:text-2xs`;

/** `flush` drops the box's edges when it sits INSIDE a card that has them. The
 *  heading overrides shrink MarkdownContent's chat-bubble sizes. */
function Md({ text, flush = false }: { text: string; flush?: boolean }) {
  return (
    // Fill and border on an outer box: the scroll fade is a mask and would fade them too.
    <div className={`bg-well overflow-hidden ${flush ? '' : 'rounded-lg border border-edge-dim'}`}>
    <div className={`scroll-mask max-h-64 overflow-y-auto p-3 ${MD_SCALE}`}>
      <MarkdownContent content={text} literalHtml />
    </div>
    </div>
  );
}

/** One card per file or skill: its text and what was cut share a container. */
function DetailCard({ header, children }: { header: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-edge-dim bg-inset/50 overflow-hidden">
      {header}
      {/* No border-t: no full-width line inside a card. */}
      <div>{children}</div>
    </div>
  );
}

/** An expand-in-place row. */
function ExpandRow({ title, description, body }: { title: string; description?: string; body: React.ReactNode }) {
  // The shared FoldRow, not a hand-built fold.
  return <FoldRow title={title} description={description} flush>{body}</FoldRow>;
}

/** The got/cut switch. Renders as bands inside a DetailCard, so it owns no margins. */
function CutBlock({ fullText, supplied, what }: { fullText?: string | null; supplied: string; what: string }) {
  const [view, setView] = useState<'got' | 'cut'>('got');
  const diffable = !!fullText && fullText !== supplied;
  if (!diffable) return <Md text={supplied} flush />;
  const cutCount = Math.max(0, countLines(fullText) - countLines(supplied));
  return (
    <>
      <div className="p-2.5 space-y-2">
        <SegmentedTabs
          variant="contained"
          aria-label={`${what}: what the assistant got, or what was cut`}
          tabs={[{ id: 'got', label: 'What it got' }, { id: 'cut', label: 'What was cut' }]}
          value={view}
          onChange={(v) => setView(v as 'got' | 'cut')}
        />
        {/* Lines, not characters: a unit a person can picture. */}
        <p className="text-3xs text-fg-muted">
          {view === 'got' ? `${linesLabel(countLines(supplied))} the assistant read` : `${linesLabel(cutCount)} it never saw`}
        </p>
        {view === 'cut' && (
          <p className="text-2xs text-fg-muted leading-snug">
            Red was cut — the assistant never saw it. Green is the shorter version it got instead.
          </p>
        )}
      </div>
      {/* No border-t: no full-width line inside a card. */}
      <div>
        {view === 'cut'
          // fill: this wrapper already scrolls, so UnifiedDiff must not add its own cap and scrollbar.
          ? <div className="bg-well overflow-hidden"><div className="scroll-mask max-h-64 overflow-y-auto"><UnifiedDiff oldStr={fullText} newStr={supplied} fill /></div></div>
          : <Md text={supplied} flush />}
      </div>
    </>
  );
}

/** A file's text, fetched when this block is on screen (it does not ride with the
 *  context). A failure names no cause: there are several. */
function FileText({ sessionId, kind, id, what }: { sessionId?: string; kind: 'project' | 'user' | 'skill'; id?: string; what: string }) {
  const [attempt, setAttempt] = useState(0);
  const fetched = useSessionContextText(sessionId, kind, id, true, attempt);
  if (!fetched || fetched.state === 'loading') return <p className="p-3 text-2xs text-fg-muted">Reading…</p>;
  if (fetched.state === 'error') {
    return kind === 'user'
      ? <div className="p-2.5"><ErrorState variant="inline" message="Couldn’t read your instructions file (CLAUDE.md)." onRetry={() => setAttempt((n) => n + 1)} /></div>
      : <p className="p-3 text-2xs text-fg-muted">This file couldn’t be read.</p>;
  }
  const { text, full, truncated } = fetched.value;
  return truncated
    ? <CutBlock fullText={full} supplied={text} what={what} />
    : <Md text={text} flush />;
}

/** One instruction file, its text open. The line under the name says when it is
 *  read; a shortened file also says so. */
function RulesCard({ file, kind, label, sessionId, openFile, id }: {
  file: { path: string; truncated: boolean; note?: string | null; notUsed?: string | null };
  kind: 'project' | 'user';
  id?: string;
  label: string;
  sessionId?: string;
  openFile: (p: string) => void | Promise<void>;
}) {
  // The engine's own note is written for the model, so it is not shown.
  const description = [
    file.truncated && label.startsWith('Read before') ? null : label,
    file.truncated ? 'Shortened to fit this model' : null,
    // Only one file per folder is used; name the one that was not.
    file.notUsed ? `${file.notUsed} here not used` : null,
  ].filter(Boolean).join(' · ');
  return (
    <DetailCard
      header={(
        <SettingRow
          variant="item"
          className="rounded-none bg-transparent"
          icon={<Dot ok={!file.truncated} />}
          title={basename(file.path)}
          description={description}
          accessory={<Button variant="secondary" size="sm" onClick={() => { void openFile(file.path); }}>Open</Button>}
        />
      )}
    >
      <FileText sessionId={sessionId} kind={kind} id={id} what={label} />
    </DetailCard>
  );
}

/** One skill, its text behind its own row: there are many, and opening them all
 *  would read every file. */
function SkillCard({ skill, sessionId, openFile }: { skill: SessionContextSkill; sessionId?: string; openFile: (p: string) => void | Promise<void> }) {
  const [open, setOpen] = useState(false);
  const fetched = useSessionContextText(sessionId, 'skill', skill.id, open);
  const path = fetched?.state === 'ready' ? fetched.value.path : null;
  return (
    // The shared FoldRow, not a hand-built fold.
    <FoldRow title={skill.label} description={skill.description} open={open} onToggle={setOpen} flush>
      {!fetched || fetched.state === 'loading' ? <p className="p-3 text-2xs text-fg-muted">Reading…</p>
        : fetched.state === 'error' ? <p className="p-3 text-2xs text-fg-muted">This skill couldn’t be read.</p>
          : (
            <>
              <div className="flex items-center gap-2 px-3 pt-2.5">
                <Dot ok={!fetched.value.truncated} />
                <span className="flex-1 min-w-0 text-2xs text-fg-muted truncate">
                  {fetched.value.truncated ? 'Would be shortened when used' : 'Fits in full'}
                </span>
                {path && <Button variant="secondary" size="sm" onClick={() => { void openFile(path); }}>Open</Button>}
              </div>
              {fetched.value.truncated
                ? <CutBlock fullText={fetched.value.full} supplied={fetched.value.text} what={`${skill.label} skill`} />
                : <Md text={fetched.value.text} flush />}
            </>
          )}
    </FoldRow>
  );
}

/** Collapsed it is a few words, so it never clips at panel width. */
function WarnCard({ tokens }: { tokens?: number | null }) {
  const [open, setOpen] = useState(false);
  return (
    <Callout tone="warning">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        // state-layer: it said cursor-pointer and never changed under the pointer.
        className="w-full flex items-center gap-2 text-left cursor-pointer rounded-md px-1 -mx-1 state-layer"
      >
        <span className={`flex-1 min-w-0 font-medium ${open ? '' : 'truncate'}`}>
          {open
            ? `${tokens ? `This model’s context window is small (${windowLabel(tokens)})` : 'YouCoded doesn’t know this model’s context window'}, so some rules and skills were cut and it may miss steps it would normally follow (see details below).`
            : 'Not everything fit'}
        </span>
        <svg
          className={`w-4 h-4 shrink-0 transition-transform ${open ? 'rotate-90' : ''}`}
          fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
        </svg>
      </button>
    </Callout>
  );
}

/** Split: ChatView mounts this on every render, and hooks cannot be conditional,
 *  so the outer component holds none and returns before the inner one exists. */
export default function SessionContextPopup({ open, onClose, context, sessionId }: Props) {
  if (!open || !context) return null;
  return <SessionContextPanel open={open} onClose={onClose} context={context} sessionId={sessionId} />;
}

/** Rows shown before "Show all N". The cut applies only above CAP + 1, so a click never hides one row. */
const ROWS_BEFORE_SHOW_ALL = 5;

/** `all` is held by the panel: a tab's content is unmounted when you switch, and what you opened must stay. */
function CappedRows<T>({ items, render, all, onShowAll }: { items: readonly T[]; render: (item: T) => React.ReactNode; all: boolean; onShowAll: () => void }) {
  const visible = all || items.length <= ROWS_BEFORE_SHOW_ALL + 1 ? items : items.slice(0, ROWS_BEFORE_SHOW_ALL);
  return (
    <div className="space-y-1.5">
      {visible.map(render)}
      {visible.length < items.length && (
        <div>
          <Button variant="secondary" size="sm" onClick={onShowAll}>Show all {items.length}</Button>
        </div>
      )}
    </div>
  );
}

/** One labelled group on a tab. No loose text: an empty group says so as a row. */
function Group({ label, count, children }: { label: string; count?: number; children: React.ReactNode }) {
  return (
    <section>
      <SectionLabel className="mb-2">
        {label}{count !== undefined && count > 0 && <span className="ml-1.5 text-2xs font-normal">{count}</span>}
      </SectionLabel>
      {children}
    </section>
  );
}

/** A group's "nothing here" row. */
function Note({ title, description }: { title: string; description?: string }) {
  return <SettingRow variant="item" title={title} description={description} />;
}

/** "3 skills", "1 tool" — and nothing at all for zero, so a summary line never
 *  reads "0 tools" about a list the app was simply not told. */
const countWord = (n: number, one: string, many = `${one}s`) => (n > 0 ? `${n} ${n === 1 ? one : many}` : null);

/** Tools that came from a connected add-on are named `mcp__<add-on>__<tool>`.
 *  Grouped by add-on so twenty tools from one add-on are one row, not twenty. */
function splitTools(tools: readonly string[]): { builtIn: string[]; addOns: Array<{ name: string; tools: string[] }> } {
  const builtIn: string[] = [];
  const byAddOn = new Map<string, string[]>();
  for (const t of tools) {
    const parts = t.split('__');
    if (parts.length >= 3 && parts[0] === 'mcp') {
      const list = byAddOn.get(parts[1]) ?? [];
      list.push(parts.slice(2).join('__'));
      byAddOn.set(parts[1], list);
    } else builtIn.push(t);
  }
  return { builtIn, addOns: [...byAddOn].map(([name, list]) => ({ name, tools: list })) };
}

/** "1 skill · 2 rules files · 1 add-on" — what an enabled plugin brings, in the Overview's own count words (undefined = nothing). */
function pluginContents(pl: { skills: string[]; rules: string[]; mcpServers: string[]; hooks: string[] }): string | undefined {
  return [countWord(pl.skills.length, 'skill'), countWord(pl.rules.length, 'rules file'), countWord(pl.mcpServers.length, 'connection'), countWord(pl.hooks.length, 'hook')]
    .filter(Boolean).join(' · ') || undefined;
}

/** Hooks files (Antigravity), one row per file. Drawn only for a record that carries the list. */
function HookGroup({ files, scope, openFile }: { files: SessionContext['hookFiles']; scope: 'global' | 'project'; openFile: (p: string) => void | Promise<void> }) {
  // No "none" row: other engines have no Hooks group.
  const mine = (files ?? []).filter((f) => f.scope === scope);
  if (mine.length === 0) return null;
  return (
    <Group label="Hooks" count={mine.length}>
      <div className="space-y-1.5">
        {mine.map((f) => (
          <SettingRow
            key={f.path}
            variant="item"
            title={basename(f.path)}
            // "off" is the app's one word for it.
            description={f.hooks.length === 0 ? undefined : f.hooks.map((h) => (h.enabled ? h.name : `${h.name} (off)`)).join(', ')}
            accessory={<Button variant="secondary" size="sm" onClick={() => { void openFile(f.path); }}>Open</Button>}
          />
        ))}
      </div>
    </Group>
  );
}

type TabId = 'overview' | 'global' | 'project';

function SessionContextPanel({ open, onClose, context, sessionId }: Props & { context: SessionContext }) {
  const [tab, setTab] = useState<TabId>('overview');
  const openFile = useOpenFilepath(sessionId);
  // Which long lists were opened in full, kept across tab switches.
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const capped = (key: string) => ({ all: opened.has(key), onShowAll: () => setOpened((o) => new Set(o).add(key)) });
  // The editor on the every-project file, and a count of its closings so the row looks at the disk again.
  const [adding, setAdding] = useState(false);
  const [check, setCheck] = useState(0);

  // Older records have one file; newer ones list the broad-to-narrow chain.
  const projectFiles: ProjectInstructionSummary[] = context.projectInstructionFiles ?? (context.projectInstructions ? [context.projectInstructions] : []);
  // The last file the folders name: imports follow the file that asked, so they are not "this project's" file.
  const rules = projectFiles.filter((f) => !f.importedBy).at(-1) ?? null;
  const skills = context.skills ?? [];
  // A record from before `scope` existed has none; those go to Global.
  const projectSkills = skills.filter((s) => s.scope === 'project');
  const globalSkills = skills.filter((s) => s.scope !== 'project');
  const tools = context.tools ?? [];
  const { builtIn, addOns } = splitTools(tools);
  const dropped = context.droppedMcpServers ?? [];
  // Shared with the strip, so an amber line can never open a panel saying
  // everything fit — see session-context-facts.ts for what counts.
  const trimmed = wasTrimmed(context);
  // An `@` line left out means these are not the full rules, though nothing was cut to fit.
  const leftOut = projectFiles.some((f) => !!f.skippedImports?.length);
  // Claude Code and Antigravity build their own instructions, so what YouCoded
  // cannot see is worded as theirs, never as empty. Three engines: no two-way test.
  const otherEngine = context.assembledBy === 'claude-code' || context.assembledBy === 'antigravity';
  const engine = context.assembledBy === 'claude-code' ? 'Claude Code' : context.assembledBy === 'antigravity' ? 'Antigravity' : 'YouCoded';
  const userRules = context.userInstructions ?? null;
  // Every-project files: one for Claude Code and YouCoded (userInstructions), several for Antigravity (its own and each
  // enabled plugin's). An unreadable one was never given, so it is not counted.
  const globalRules: Array<ProjectInstructionSummary & { plugin?: string }> = context.globalInstructionFiles ?? (userRules && !userRules.unreadable ? [userRules] : []);
  const everyProjectPath = context.userInstructionsPath;
  const ofScope = (files: SessionContextFile[] | undefined, scope: 'global' | 'project') => (files ?? []).filter((f) => f.scope === scope);
  // Rules folder, commands and helpers, each on the tab where its folder applies. The rules folder sits under
  // the rules; commands and helpers under the skills.
  const extras = (scope: 'global' | 'project', which: 'rules' | 'rest') => {
    const whose = scope === 'global' ? 'Your' : 'Project';
    return [
      { key: 'rules', label: `${whose} rules folder`, files: ofScope(context.ruleFiles, scope), title: (f: SessionContextFile) => f.name, about: ruleWhen },
      { key: 'commands', label: `${whose} commands`, files: ofScope(context.commandFiles, scope), title: (f: SessionContextFile) => `/${f.name}`, about: (f: SessionContextFile) => f.description },
      { key: 'helpers', label: `${whose} specialists`, files: ofScope(context.helperFiles, scope), title: (f: SessionContextFile) => f.name, about: (f: SessionContextFile) => f.description },
    ].filter((g) => (g.key === 'rules') === (which === 'rules') && g.files.length > 0).map((g) => (
      <Group key={g.key} label={g.label} count={g.files.length}>
        <CappedRows
          items={g.files}
          {...capped(`${scope}-${g.key}`)}
          render={(f) => <FileRow key={f.path} file={f} title={g.title(f)} description={g.about(f)} openFile={openFile} />}
        />
      </Group>
    ));
  };
  const servers = context.toolServers ?? [];
  const facts = context.engineFacts ?? {};
  const modelFacts = [facts.effort && `${facts.effort} effort`, facts.mode && `${facts.mode} mode`, facts.plan && `${facts.plan} plan`].filter(Boolean).join(' · ');
  const skillsHidden = context.skillsOffered === false && skills.length > 0;
  const skillsWord = `${skills.length} skill${skills.length === 1 ? '' : 's'}`;
  const toolsWord = `${tools.length} tool${tools.length === 1 ? '' : 's'}`;

  // A host that cannot split the prompt still sends `systemPrompt`; show it whole.
  const sections = context.systemPromptSections
    ?? (context.systemPrompt ? [{ id: 'all', label: 'System instructions', text: context.systemPrompt }] : []);

  // The two summary lines on Overview. Each names only what the app can count.
  const globalGiven = [
    countWord(globalRules.length + ofScope(context.ruleFiles, 'global').length, 'rules file'),
    countWord(globalSkills.length, 'skill'),
    countWord(ofScope(context.commandFiles, 'global').length, 'command'),
    countWord(ofScope(context.helperFiles, 'global').length, 'specialist'),
    countWord(tools.length, 'tool'),
  ].filter(Boolean).join(' · ');
  const projectGiven = [
    countWord(projectFiles.length + ofScope(context.ruleFiles, 'project').length, 'rules file'),
    countWord(projectSkills.length, 'skill'),
    countWord(ofScope(context.commandFiles, 'project').length, 'command'),
    countWord(ofScope(context.helperFiles, 'project').length, 'specialist'),
  ].filter(Boolean).join(' · ');

  const skillsWarning = skillsHidden && (
    <Callout tone="warning" title="The assistant wasn’t told about these">
      {context.contextWindowTokens ? 'This model’s window is too small to carry the list, so' : 'YouCoded doesn’t know how big this model’s window is, so it left the list out and'}{' '}
      it won’t reach for one on its own. Typing / and picking one still works.
    </Callout>
  );

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="panel"
      fill
      title="What the assistant was given"
      subtitle="Its instructions, skills and tools for this chat."
      screen="chat/session-context"
    >
      {/* 16px between groups. */}
      <div className="space-y-4">
        {/* Scrolls sideways so no label is cut on a phone. */}
        <div className="scroll-mask scroll-mask--chips -mx-1 px-1 overflow-x-auto">
          <SegmentedTabs
            variant="contained"
            aria-label="What the assistant was given"
            tabs={[
              { id: 'overview', label: 'Overview' },
              { id: 'global', label: 'Global context' },
              { id: 'project', label: 'Project context' },
            ]}
            value={tab}
            onChange={(v) => setTab(v as TabId)}
          />
        </div>

        {tab === 'overview' && (
          <>
            {trimmed ? (
              <WarnCard tokens={context.contextWindowTokens} />
            ) : (
              <div className="rounded-lg bg-inset/50 px-3 py-2.5 flex items-start gap-2">
                <span className="mt-1.5"><Dot ok /></span>
                <p className="text-2xs text-fg-2 leading-relaxed">
                  {otherEngine ? (
                    <>
                      <span className="font-medium text-fg">This chat is running on {engine},</span>{' '}
                      which uses its own settings and instructions. This menu may not be 100% accurate:
                      your assistant may have loaded tools, instructions or settings not listed here.
                    </>
                  ) : (
                    <>
                      <span className="font-medium text-fg">Everything fit.</span>{' '}
                      {rules
                        ? `The assistant has this project’s ${leftOut ? '' : 'full '}rules, ${skillsWord} and ${toolsWord}.`
                        : `The assistant has ${skillsWord} and ${toolsWord}.`}
                    </>
                  )}
                </p>
              </div>
            )}

            {trimmed && (
              <section>
                <SectionLabel className="mb-2">What was left out</SectionLabel>
                <div className="space-y-1.5">
                  {globalRules.some(f => f.truncated) && (
                    <SettingRow
                      variant="item"
                      icon={<Dot ok={false} />}
                      title="Your rules"
                      description={shortenedSummary(globalRules)}
                      onClick={() => setTab('global')}
                    />
                  )}
                  {projectFiles.some(f => f.truncated) && (
                    <SettingRow
                      variant="item"
                      icon={<Dot ok={false} />}
                      title="This project’s rules"
                      description={shortenedSummary(projectFiles)}
                      onClick={() => setTab('project')}
                    />
                  )}
                  {/* Below the catalog threshold the assistant is never told a skill exists. */}
                  {skillsHidden && (
                    <SettingRow
                      variant="item"
                      icon={<Dot ok={false} />}
                      title="Your skills"
                      description={`The assistant wasn’t told about ${skillsWord} — you can still start one by typing /`}
                      // Most skills are global; a project with only its own goes to its own tab.
                      onClick={() => setTab(globalSkills.length > 0 ? 'global' : 'project')}
                    />
                  )}
                  {dropped.map((d) => (
                    <SettingRow key={d} variant="item" icon={<Dot ok={false} />} title={`${d} connection`} description="Not attached — its tools can’t be used in this chat" onClick={() => setTab('global')} />
                  ))}
                </div>
              </section>
            )}

            {/* Names who runs the chat; what Claude Code hides is said in the box above. */}
            <section>
              <SectionLabel className="mb-2">Engine</SectionLabel>
              <div className="space-y-1.5">
                <SettingRow
                  variant="item"
                  title="Runs this chat"
                  description={otherEngine
                    ? 'Writes its own system instructions and picks its own tools'
                    : 'Writes the system instructions and attaches the tools'}
                  // The engine's own version, when it reported one (Antigravity), beside its name.
                  value={facts.version ? `${engine} ${facts.version}` : engine}
                />
                {/* Model's second line, not extra rows: the Overview must fit one screen. */}
                <SettingRow variant="item" title="Model" description={modelFacts || undefined} value={context.modelLabel ?? 'Unknown'} />
                <SettingRow
                  variant="item"
                  title="Context window"
                  description={trimmed && context.contextWindowTokens ? 'How much it can hold at once — small' : 'How much it can hold at once'}
                  // Never a number we cannot check: Claude Code's window depends on plan and model.
                  value={context.contextWindowTokens ? `${windowLabel(context.contextWindowTokens)} tokens` : otherEngine ? `Set by ${engine}` : 'Unknown'}
                />
              </div>
            </section>

            {/* One row per tab, so a count is also the way to the thing counted. */}
            <section>
              <SectionLabel className="mb-2">Given</SectionLabel>
              <div className="space-y-1.5">
                <SettingRow
                  variant="item"
                  title="Global context"
                  description={globalGiven ? `The same in every project · ${globalGiven}` : 'The same in every project'}
                  onClick={() => setTab('global')}
                />
                <SettingRow
                  variant="item"
                  title="Project context"
                  description={projectGiven ? `Only in this project · ${projectGiven}` : 'Nothing is specific to this project'}
                  onClick={() => setTab('project')}
                />
              </div>
            </section>
          </>
        )}

        {tab === 'global' && (
          <>
            {/* Yours first, the engine's after. */}
            <Group label="Your rules" count={globalRules.length > 1 ? globalRules.length : undefined}>
              {everyProjectPath && (userRules?.unreadable || globalRules.length === 0) ? (
                <EveryProjectFile
                  path={everyProjectPath}
                  unreadable={userRules?.unreadable}
                  // Not a paired screen: this file is in no project, so the computer refuses it there (ipc/project.ts).
                  canCreate={getCapabilities().projectWrites && !isRemoteMode()}
                  check={check}
                  onAdd={() => setAdding(true)}
                  openFile={openFile}
                />
              ) : globalRules.length > 0 ? (
                <div className="space-y-2">
                  {globalRules.map((file) => (
                    <React.Fragment key={file.path}>
                      <RulesCard
                        file={file}
                        kind="user"
                        // There can be several every-project files, so the row says which.
                        id={context.globalInstructionFiles ? file.path : undefined}
                        label={file.importedBy ? `Imported by ${basename(file.importedBy)}`
                          : file.plugin ? `From the “${file.plugin}” plugin` : 'Read before every chat, in every project'}
                        sessionId={sessionId}
                        openFile={openFile}
                      />
                      <SkippedImports skipped={file.skippedImports} />
                    </React.Fragment>
                  ))}
                </div>
              ) : (
                <Note title="No every-project rules file" />
              )}
            </Group>

            {extras('global', 'rules')}

            <Group label="Your skills" count={globalSkills.length}>
              {globalSkills.length > 0 && skillsWarning}
              {globalSkills.length === 0 ? (
                <Note title="No skills installed" />
              ) : (
                <div className={skillsHidden ? 'mt-2' : ''}>
                  <CappedRows items={globalSkills} {...capped('global-skills')} render={(sk) => <SkillCard key={sk.id} skill={sk} sessionId={sessionId} openFile={openFile} />} />
                </div>
              )}
              {/* Listed by the engine but in no scanned folder. "Offered by", not "Built into": never a guess. */}
              {context.offeredCommands && context.offeredCommands.length > 0 && (
                <div className="mt-1.5">
                  <FoldRow title={`Offered by ${engine}`} description={countWord(context.offeredCommands.length, 'command') ?? undefined}>
                    <ul className="space-y-2">
                      {context.offeredCommands.map((c) => (
                        <li key={c.name}>
                          <span className="block text-2xs font-medium text-fg">/{c.name}</span>
                          {c.description && <span className="block text-2xs text-fg-muted leading-snug">{c.description}</span>}
                        </li>
                      ))}
                    </ul>
                  </FoldRow>
                </div>
              )}
            </Group>

            {extras('global', 'rest')}

            {/* Both the assistant's own instructions and the general ones. */}
            <Group label="System instructions" count={sections.length}>
              {sections.length === 0 ? (
                otherEngine
                  ? <Note title={`Written by ${engine}`} description="It doesn’t share them with YouCoded" />
                  : <Note title="Nothing was reported for this chat" />
              ) : (
                <div className="space-y-1.5">
                  {sections.map((s) => (
                    <ExpandRow
                      key={s.id}
                      title={s.label}
                      // A copy of an assistant changes only its own instructions ('all' is a prompt not split into parts).
                      description={`${s.id === 'preset' || s.id === 'all' ? '' : 'Built in · '}${linesLabel(countLines(s.text))}`}
                      body={<Md text={s.text} />}
                    />
                  ))}
                </div>
              )}
              {/* Only YouCoded's own instructions can be swapped for yours. */}
              {!otherEngine && window.claude?.native?.supported === true && featureWorks('own-assistants') && (
                <div className="mt-1.5">
                  <SettingRow
                    variant="item"
                    title="Want different instructions?"
                    accessory={(
                      <Button variant="secondary" size="sm" onClick={() => {
                        onClose();
                        if (context.assistantName) requestAssistantEdit(context.assistantName);
                        window.dispatchEvent(new CustomEvent(OPEN_ASSISTANTS_EVENT));
                      }}>
                        {context.assistantName ? `Edit ${context.assistantName}` : 'Make your own assistant'}
                      </Button>
                    )}
                  />
                </div>
              )}
            </Group>

            {/* One collapsible row for all built-in tools, one per add-on. */}
            <Group label="Tools" count={tools.length}>
              {tools.length === 0 ? (
                otherEngine
                  ? <Note title={`Chosen by ${engine}`} description="YouCoded isn’t told which tools it picked" />
                  : <Note title="No tools" description="The assistant can only talk in this chat" />
              ) : (
                <div className="space-y-1.5">
                  {builtIn.length > 0 && (
                    <FoldRow title={`Built into ${engine}`} description={countWord(builtIn.length, 'tool') ?? undefined}>
                      <ul className="space-y-2">
                        {builtIn.map((t) => (
                          <li key={t}>
                            <span className="block text-2xs font-medium text-fg">{t}</span>
                            <span className="block text-2xs text-fg-muted leading-snug">{toolBlurb(t)}</span>
                          </li>
                        ))}
                      </ul>
                    </FoldRow>
                  )}
                  {addOns.map((a) => (
                    <FoldRow key={a.name} title={`${a.name} connection`} description={countWord(a.tools.length, 'tool') ?? undefined}>
                      <ul className="space-y-1">
                        {a.tools.map((t) => <li key={t} className="text-2xs text-fg-2 break-words">{t}</li>)}
                      </ul>
                    </FoldRow>
                  ))}
                </div>
              )}
              {/* Add-ons whose tools only the engine knows: one row each. */}
              {servers.length > 0 && (
                <div className="mt-1.5 space-y-1.5">
                  {servers.map((sv) => (
                    <SettingRow
                      key={`${sv.source}:${sv.plugin ?? ''}:${sv.name}`}
                      variant="item"
                      title={`${sv.name} connection`}
                      description={!sv.enabled ? 'Off' : sv.source === 'plugin' ? `From the “${sv.plugin}” plugin` : undefined}
                    />
                  ))}
                </div>
              )}
              {dropped.length > 0 && (
                <div className="mt-1.5">
                  <Callout tone="warning" title="Not attached">
                    {dropped.join(', ')} — there was no room for {dropped.length === 1 ? 'its' : 'their'} tools, so the assistant can’t use them in this chat.
                  </Callout>
                </div>
              )}
            </Group>

            {/* Absent when the list could not be had, rather than "none". No fold: contents are listed above. */}
            {context.plugins && context.plugins.length > 0 && (
              <Group label="Plugins" count={context.plugins.length}>
                <div className="space-y-1.5">
                  {context.plugins.map((pl) => (
                    <SettingRow key={pl.name} variant="item" title={`${pl.name} plugin`} description={pl.enabled ? pluginContents(pl) : 'Off'} />
                  ))}
                </div>
              </Group>
            )}
            <HookGroup files={context.hookFiles} scope="global" openFile={openFile} />
          </>
        )}

        {tab === 'project' && (
          <>
            <Group label="Project rules" count={projectFiles.length}>
              {projectFiles.length === 0 ? (
                <Note title="No rules file for this project" />
              ) : (
                <div className="space-y-2">
                  {projectFiles.map((file) => (
                    <React.Fragment key={file.path}>
                      <RulesCard
                        file={file}
                        kind="project"
                        id={context.projectInstructionFiles ? file.path : undefined}
                        // By folder, not position: several files can all be "this project".
                        label={file.importedBy ? `Imported by ${basename(file.importedBy)}`
                          : instructionLabel(file.path, file === rules || (!!rules && ruleFolder(file.path).join('/') === ruleFolder(rules.path).join('/')))}
                        sessionId={sessionId}
                        openFile={openFile}
                      />
                      <SkippedImports skipped={file.skippedImports} />
                    </React.Fragment>
                  ))}
                </div>
              )}
            </Group>

            {extras('project', 'rules')}

            <Group label="Project skills" count={projectSkills.length}>
              {projectSkills.length > 0 && skillsWarning}
              {projectSkills.length === 0 ? (
                <Note title="No skills of its own" description="Skills kept in this project’s folder would show here" />
              ) : (
                <div className={skillsHidden ? 'mt-2' : ''}>
                  <CappedRows items={projectSkills} {...capped('project-skills')} render={(sk) => <SkillCard key={sk.id} skill={sk} sessionId={sessionId} openFile={openFile} />} />
                </div>
              )}
            </Group>
            {extras('project', 'rest')}
            <HookGroup files={context.hookFiles} scope="project" openFile={openFile} />
          </>
        )}
      </div>
      {adding && everyProjectPath && (
        <ContextEditorOverlay
          project={{ path: folderOf(everyProjectPath) }}
          file={{ id: `global:${everyProjectPath}`, scope: 'global', kind: 'claude-md', label: 'CLAUDE.md', absolutePath: everyProjectPath, timing: 'always-everywhere', editable: true, blastRadius: 'global' }}
          startEditing
          onClose={() => { setAdding(false); setCheck((n) => n + 1); }}
        />
      )}
    </Dialog>
  );
}
