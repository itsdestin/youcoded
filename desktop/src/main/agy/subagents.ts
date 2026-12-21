// What Antigravity's sub-agents are doing, put on the call that started them. Two sources describe one chat: ACP (always
// there, but silent about a sub-agent's own work) and the reporter plugin's reports (report-channel.ts; may be late, doubled, out of
// order or missing). Every event of the chat passes `fromAcp`, every report `report`, and out come the events the chat already knows
// how to draw: the stamped child events and `background-task` ends of a Claude Code helper. With no reports, `fromAcp` only marks a sub-agent as at work, and as over when the turn ends.
// A report is only ever extra detail about something finished. It is not trusted further: a command run in the chat could send one. So a
// step ACP has drawn (which is every step that asks for approval) is changed, finished or ended by ACP alone.
import { randomUUID } from 'node:crypto';
import { stampSubagent, type StampableEvent, type TranscriptEvent } from '../../shared/types';
import { AcpTranslator } from './acp-translator';
import { isRecord, type AcpToolCallFields } from './acp-types';
import type { AgyReport } from './report-channel';
import { AGY_NO_ANSWER, AGY_SAID_NO, AGY_UNHEARD } from '../../shared/agy-subagent-words';

/** Who asks, when a permission ask comes from a sub-agent (the `specialist` field of a PermissionRequest). */
export interface AgyAskOwner { childId: string; agentType: string; title: string; parentToolCallId: string }

type EndStatus = 'completed' | 'failed' | 'stopped' | 'ended';
/** `unreported` = the turn ended and nothing ever said how this one did; `unheard` = and no report of any kind came in that turn. */
interface End { status: EndStatus; summary?: string; unreported?: boolean; unheard?: boolean }
interface Child {
  id: string;
  launch: Launch;
  /** Started by another sub-agent: it shows on the same card, but the card does not wait for it. */
  nested: boolean;
  /** Two launches were reported to have started it, so one report is false and we cannot tell which. */
  disputed?: boolean;
  ended?: End;
  /** The last thing it sent to the agent that started it: its final report once it has ended. */
  message?: string;
  /** Its steps by row id. `open` / `closed` = drawn by ACP; `reported` = drawn, finished, from a report. */
  rows: Map<string, 'open' | 'closed' | 'reported'>;
}
/** One `invoke_subagent` call of the main agent. Google documents that one call can start several sub-agents; they share its card. */
interface Launch { callId: string; children: Child[]; /** The id its card knows it by: the sub-agent's own, or the call's when the card had ended before we learned it. */ taskId: string; /** Set while we do not know its sub-agents: how it ended. */ over?: End; /** The call the next end answers: the launch, or the message that woke a finished sub-agent. */ latestCallId: string; lastEnd?: string }
/** What a call of the main agent that ACP draws carries besides its own result. */
type Extra = { result?: string; backgroundTaskId?: string; resumedTaskId?: string };

const MAX_WAITING = 200;
const MAX_WAITING_CHARS = 2_000_000;
const CHILD_ID = /"conversationId":\s*"([0-9a-f-]{36})"/g;
const LIMITS = new Set(['MAX_INVOCATIONS', 'MAX_FORCED_INVOCATIONS', 'MAX_TOKEN_BUDGET_EXCEEDED']);
/** ACP's `kind` for the tool names a hook gives (as recorded); ACP sends it, hooks do not. Anything else is `other`. */
const KINDS: Record<string, string> = { read_file: 'read', write_file: 'edit', edit_file: 'edit', run_command: 'execute', call_mcp_tool: 'execute', search_web: 'search' };

/** Reported step text kept per chat (characters). Past it a step still shows, without its output: the saved chat must not grow without end. */
const MAX_KEPT_CHARS = 10_000_000;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
interface Asker { title: string; type: string }
/**
 * Who a launch call starts, from ACP's own announcement of it as the card has it (tool-shapes.ts). `invoke_subagent` took {Prompt, Role,
 * TypeName} in every recording; Google's page shows a `Subagents` list of the same, which the card keeps as raw text in place of the prompt.
 */
function askersOf(input: Record<string, unknown>): Asker[] {
  let list = isRecord(input.otherArguments) ? input.otherArguments.Subagents : undefined;
  if (!list && !input.description) {
    try { const raw: unknown = JSON.parse(str(input.prompt)); if (isRecord(raw)) list = raw.Subagents; } catch { /* benign: ordinary instructions, not a list */ }
  }
  if (Array.isArray(list)) return list.map((a) => (isRecord(a) ? { title: str(a.Role), type: str(a.TypeName) } : { title: '', type: '' }));
  return [{ title: str(input.description), type: str(input.subagent_type) }];
}

export class AgySubagents {
  private readonly children = new Map<string, Child>();
  /** Every sub-agent call ACP has answered or a report has explained. */
  private readonly launches = new Map<string, Launch>();
  /** Steps the person said No to, and the sub-agents of which any other step came to an end. WHY kept by id and not on the sub-agent:
   *  both can be known before anyone has said whose the sub-agent is. */
  private readonly refusals = new Set<string>();
  /** Steps agy gave up on because nobody answered their approval in time (`<child>:<call>`). Like a No, they did not run. */
  private readonly unanswered = new Set<string>();
  private readonly worked = new Set<string>();
  /** The main agent's calls that ACP has drawn. A report adds to a call only once it is on screen. */
  private readonly drawn = new Map<string, 'open' | 'empty' | 'answered' | 'failed'>();
  /** Result text of this turn's answered calls: adding a mark to a card sends its result again, which must not blank it. Emptied as the turn ends. */
  private readonly texts = new Map<string, string>();
  private readonly extras = new Map<string, Extra>();
  /** The calls that start sub-agents, as ACP announced them. WHY from ACP: a report naming another call could put an approval on a card that shows none. */
  private readonly askers = new Map<string, Asker[]>();
  /** The calls ACP announced as web searches: only these may be given a reported result, or a false one could be written onto a command. */
  private readonly searches = new Set<string>();
  private keptChars = 0;
  /** Reports that cannot be shown yet (see `hold`). Bounded; dropped as the turn ends. */
  private waiting: AgyReport[] = [];
  private waitingChars = 0;
  private readonly translator: AcpTranslator;
  /** Has any report come since the turn began? WHY by what is heard and not by whether the plugin is installed: on Windows, with an older
   *  Antigravity or with the plugin removed nothing comes, and then every sub-agent ends without a word although nothing went wrong. */
  private heard = false;
  /** How the last turn ended, until the next message. WHY: a report that arrives after the end must not open something nothing will close. */
  private turnEnd: 'completed' | 'stopped' | null = null;

  constructor(private readonly sessionId: string, private readonly emit: (event: TranscriptEvent) => void,
    /** Gives YouCoded's own tool servers their plain names, as ACP's calls get them (mcp-calls.ts). */
    private readonly shown: (call: AcpToolCallFields) => AcpToolCallFields = (call) => call,
    ownFile?: (path: string) => boolean) {
    // WHY a translator of its own: a sub-agent's step gets the same name, input and result text as the main agent's, from the same code.
    this.translator = new AcpTranslator({ sessionId, ownFile });
  }

  // ── from ACP ──────────────────────────────────────────────────────────────────────────────────────────────────────
  /** One translated event on its way to the chat. Emits it, or what it becomes. */
  fromAcp(event: TranscriptEvent): void {
    switch (event.type) {
      case 'tool-use': {
        const id = event.data.toolUseId;
        const child = this.childOfRow(id);
        if (child) {
          // WHY drawn again whatever we have: ACP's name and arguments replace anything a report said about this step.
          if (child.rows.get(id) !== 'closed') { child.rows.set(id, 'open'); this.emitFor(child, event); }
          return;
        }
        if (!this.drawn.has(id)) this.drawn.set(id, 'open');
        if (event.data.toolName === 'Agent') this.askers.set(id, askersOf(event.data.toolInput));
        if (event.data.toolName === 'WebSearch') this.searches.add(id); // only agy's `search_web` is drawn so (tool-shapes.ts)
        this.emit(event);
        this.replayWaiting();
        return;
      }
      case 'tool-result': {
        const id = event.data.toolUseId;
        const child = this.childOfRow(id);
        this.noteUnanswered(id, event);
        if (child) {
          if (child.rows.get(id) !== 'open') return;
          child.rows.set(id, 'closed');
          this.noteWork(id);
          this.emitFor(child, event);
          this.endLaunch(child.launch); // its end may have waited for this step
          return;
        }
        this.noteWork(id); // a sub-agent's step, when nobody has said yet whose it is
        const launched = !event.data.isError && this.askers.has(id);
        // WHY a sub-agent call is marked as still at work, report or not: its own result only says it was started, and drew a finished
        // tick on one that was refused, or that nobody ever heard from again.
        const extra = event.data.isError ? undefined : this.extraFor(id) ?? (launched ? { backgroundTaskId: this.launchOf(id).taskId } : undefined);
        const full = extra ? withExtra(event, extra) : event;
        if (full.data.toolResult) this.texts.set(id, full.data.toolResult);
        this.drawn.set(id, full.data.isError ? 'failed' : full.data.toolResult ? 'answered' : 'empty');
        this.emit(full);
        if (launched && this.turnEnd) this.settle(this.turnEnd);
        return;
      }
      // WHY the end of a turn settles sub-agents: agy answers a prompt only once they are all done (recording h-sub), so one still
      // open here lost its last report, was refused or was stopped. It is not called finished; a late real report still corrects it.
      case 'turn-complete': this.endTurn(event.data.stopReason === 'end_turn' ? 'completed' : 'stopped'); break;
      case 'user-interrupt': case 'session-error': this.endTurn('stopped'); break;
      case 'user-message': this.turnBegan(); break;
      default: break;
    }
    this.emit(event);
  }

  /** The sub-agent behind an ask, from its tool call id `<child>:<call>`. Undefined = draw the ask as the main agent's, as without reports. */
  ownerOf(toolUseId: string): AgyAskOwner | undefined {
    const child = this.childOfRow(toolUseId);
    if (!child) return undefined;
    // WHY no name for a disputed one: an approval must not be put in the mouth of the wrong sub-agent.
    const asker = child.disputed ? undefined : this.askers.get(child.launch.callId)?.[child.launch.children.indexOf(child)]; // none for a sub-agent's own sub-agent
    return { childId: child.id, agentType: asker?.type || 'subagent', title: asker?.title || 'A subagent', parentToolCallId: child.launch.callId };
  }

  /** The person said No to this step. */
  refused(toolUseId: string): void {
    if (toolUseId.includes(':')) this.refusals.add(toolUseId);
  }

  /** A step agy failed because its approval got no answer in time (the translator says so in AGY_NO_ANSWER). */
  private noteUnanswered(row: string, event: TranscriptEvent): void {
    if (row.includes(':') && event.type === 'tool-result' && event.data.isError && event.data.toolResult === AGY_NO_ANSWER) this.unanswered.add(row);
  }

  /** A step came to an end. WHY an error counts too: a command that ran and failed did run, and "Not run" would deny it. */
  private noteWork(row: string): void {
    const colon = row.indexOf(':');
    if (colon > 0 && !this.refusals.has(row) && !this.unanswered.has(row)) this.worked.add(row.slice(0, colon));
  }

  /** Work has begun again: from here a report may start something. Called by the host for a Compact, which shows no message of its own. */
  turnBegan(): void {
    if (this.turnEnd) this.heard = false; // not for a message sent into a running turn
    this.turnEnd = null;
  }

  private endTurn(how: 'completed' | 'stopped'): void {
    this.settle(how);
    this.turnEnd = how;
    this.texts.clear();
  }

  /** End every sub-agent still running, and every step: the turn ended, or the chat's process did. */
  settle(status: 'completed' | 'stopped'): void {
    const stopped = status === 'stopped';
    for (const child of this.children.values()) {
      for (const [row, state] of child.rows) {
        if (state !== 'open') continue;
        child.rows.set(row, 'closed');
        this.noteWork(row);
        // WHY an error only when it was stopped: a finished sub-agent's step did end, we were just not told how.
        this.emitFor(child, this.event('tool-result', { toolUseId: row, toolResult: stopped ? 'This step did not finish.' : '', isError: stopped }) as StampableEvent);
      }
      child.ended ??= stopped ? { status } : { status: 'ended', unreported: true };
    }
    for (const launch of this.launches.values()) {
      // WHY not 'stopped' with the turn: never heard of, it may have finished long before the person pressed Stop.
      if (!launch.children.length) launch.over ??= { status: 'ended', unreported: true, unheard: !this.heard };
      this.endLaunch(launch);
    }
    this.waiting = [];
    this.waitingChars = 0;
  }

  /** WHY a known child only, and not one whose step is already drawn on its own: a step must not move or double halfway through. */
  private childOfRow(rowId: string): Child | undefined {
    const colon = rowId.indexOf(':');
    if (colon < 0 || this.drawn.has(rowId)) return undefined;
    const child = this.children.get(rowId.slice(0, colon));
    return child && this.askers.has(child.launch.callId) ? child : undefined;
  }

  private extraFor(callId: string): Extra | undefined {
    const extra = this.extras.get(callId);
    return extra?.backgroundTaskId && !this.askers.has(callId) ? undefined : extra;
  }

  // ── from the reporter plugin ──────────────────────────────────────────────────────────────────────────────────────
  report(report: AgyReport): void {
    this.heard = true;
    if (report.conversation === report.root) { this.fromMainAgent(report); return; }
    const child = this.children.get(report.conversation);
    if (child && this.askers.has(child.launch.callId)) this.fromChild(child, report);
    else this.hold(report); // we do not know yet whose it is, or its card is not on screen
  }

  private hold(report: AgyReport): void {
    this.waiting.push(report);
    this.waitingChars += sizeOf(report);
    // WHY the oldest go: those of a sub-agent we will never learn about (from before a restart) must not cost a new one its steps.
    while (this.waiting.length > MAX_WAITING || this.waitingChars > MAX_WAITING_CHARS) this.waitingChars -= sizeOf(this.waiting.shift()!);
  }

  private fromMainAgent(report: AgyReport): void {
    const call = report.call;
    if (!call || report.error || this.extras.has(call.id)) return;
    if (call.name === 'search_web' && report.result) {
      if (this.searches.has(call.id)) this.add(call.id, { result: report.result });
      else if (!this.drawn.has(call.id)) this.hold(report); // ACP has not said yet what this call is
    }
    if (call.name === 'invoke_subagent') this.startChildren(call, report.result ?? '');
    if (call.name === 'send_message') this.wake(this.children.get(str(call.args.Recipient)), call.id);
  }

  private launchOf(callId: string): Launch {
    let launch = this.launches.get(callId);
    if (!launch) this.launches.set(callId, launch = { callId, latestCallId: callId, taskId: callId, children: [] });
    return launch;
  }

  private startChildren(call: NonNullable<AgyReport['call']>, result: string, startedBy?: Child): void {
    const launch: Launch = startedBy?.launch ?? this.launchOf(call.id);
    for (const [, id] of result.matchAll(CHILD_ID)) {
      const known = this.children.get(id);
      if (known) { if (known.launch !== launch) known.disputed = true; continue; }
      const child: Child = { id, launch, nested: !!startedBy, rows: new Map() };
      this.children.set(id, child);
      if (!startedBy) launch.children.push(child);
    }
    if (!startedBy && launch.children.length) {
      if (!launch.lastEnd) launch.taskId = launch.children[0].id;
      this.add(call.id, { backgroundTaskId: launch.taskId });
    }
    this.replayWaiting();
    if (this.turnEnd) this.settle(this.turnEnd); // this report came after the turn had ended
  }

  /** The main agent wrote to a sub-agent that had finished: it works again. (Documented by Google; not in our recordings.) */
  private wake(child: Child | undefined, callId: string): void {
    if (!child?.ended || this.turnEnd) return;
    child.ended = undefined;
    child.message = undefined;
    this.worked.delete(child.id);
    for (const row of this.refusals) if (row.startsWith(`${child.id}:`)) this.refusals.delete(row);
    for (const row of this.unanswered) if (row.startsWith(`${child.id}:`)) this.unanswered.delete(row);
    if (child.nested) return;
    child.launch.latestCallId = callId;
    child.launch.lastEnd = undefined;
    this.add(callId, { resumedTaskId: child.launch.taskId });
  }

  /** Put something on a main-agent call: with ACP's own result when that is still to come, else as a second result for the same card. */
  private add(callId: string, extra: Extra): void {
    this.extras.set(callId, extra);
    if (!this.extraFor(callId)) return;
    const drawn = this.drawn.get(callId);
    const text = this.texts.get(callId) ?? '';
    // Nothing to send again for a failed call, for one whose text is gone with its turn, or when ACP already gave the text.
    if (drawn !== 'empty' && !(drawn === 'answered' && text && !extra.result)) return;
    const again = withExtra(this.event('tool-result', { toolUseId: callId, toolResult: text, isError: false }) as ToolResult, extra);
    if (again.data.toolResult) { this.drawn.set(callId, 'answered'); this.texts.set(callId, again.data.toolResult); }
    this.emit(again);
  }

  private fromChild(child: Child, report: AgyReport): void {
    if (report.event === 'Stop') {
      if (report.idle === false) return; // its own background work goes on
      const { reason = '', error } = report;
      child.ended = error || reason === 'ERROR' ? { status: 'failed', summary: error ?? 'Antigravity reported an error.' }
        : LIMITS.has(reason) ? { status: 'failed', summary: 'Antigravity stopped it at a limit.' }
        : { status: reason === 'USER_CANCELED' ? 'stopped' : 'completed' };
      if (!child.nested) this.endLaunch(child.launch);
      return;
    }
    const call = report.call;
    if (!call) return;
    const row = `${child.id}:${call.id}`;
    const answer = call.name === 'send_message' && !report.error && this.isParentOf(str(call.args.Recipient), child, report.root);
    if (!answer) this.noteWork(row); // before the next line: a step ACP drew on its own is work too
    if (this.drawn.has(row) || child.rows.has(row)) return; // ACP has this step, or we were told already
    child.rows.set(row, 'reported');
    // WHY words, not a step: what a sub-agent sends to the agent that started it is its answer.
    if (answer) { this.say(child, str(call.args.Message)); return; }
    this.keptChars += sizeOf(report);
    const output = report.error ?? (this.keptChars > MAX_KEPT_CHARS ? '[shortened by YouCoded]' : report.result ?? '');
    const update = this.shown({
      sessionUpdate: 'tool_call', toolCallId: row, name: call.name, args: call.args, kind: KINDS[call.name] ?? 'other', title: words(call.name),
      status: report.error ? 'failed' : 'completed', content: [{ type: 'content', content: { type: 'text', text: output } }],
    } as AcpToolCallFields);
    for (const event of this.translator.update({ sessionId: this.sessionId, update } as Parameters<AcpTranslator['update']>[0]).events) {
      this.emitFor(child, withEditText(event, call.args) as StampableEvent);
    }
    if (!report.error && call.name === 'invoke_subagent') this.startChildren(call, report.result ?? '', child);
  }

  private isParentOf(recipient: string, child: Child, root: string): boolean {
    return child.nested ? recipient === root || this.children.has(recipient) : recipient === root;
  }

  private say(child: Child, message: string): void {
    if (!message) return;
    child.message = message;
    this.emitFor(child, this.event('assistant-text', { text: message }) as StampableEvent);
    if (!child.nested) this.endLaunch(child.launch); // in case the Stop report overtook it
  }

  /** Tell the card how its work ended, once every sub-agent of the call has; again only if a later report changes the answer. */
  private endLaunch(launch: Launch): void {
    if (launch.children.length ? launch.children.some((c) => !c.ended) : !launch.over) return;
    // WHY it waits for ACP's open steps: one of them may be asking for approval, and a report must not make the card read finished over it.
    for (const c of this.children.values()) if (c.launch === launch && [...c.rows.values()].includes('open')) return;
    const result = launch.children.map((c) => c.message).filter(Boolean).join('\n\n');
    const backgroundTask = { taskIds: [launch.taskId], ...this.howItEnded(launch, !!result), ...(result ? { result } : {}) };
    const key = JSON.stringify(backgroundTask);
    if (launch.lastEnd === key) return;
    launch.lastEnd = key;
    this.emit(this.event('background-task', { toolUseId: launch.latestCallId, backgroundTask }));
  }

  /** What is known about how a card's sub-agents ended. Finished only when each of them said so and none was refused. */
  private howItEnded(launch: Launch, said: boolean): Pick<BackgroundTaskEnd, 'status' | 'summary' | 'ending'> {
    const { children } = launch;
    const ends = children.length ? children.map((c) => c.ended!) : [launch.over!];
    const plain = ({ status, summary }: End) => ({ status, ...(summary ? { summary } : {}) });
    const failed = ends.find((e) => e.status === 'failed');
    if (failed) return plain(failed);
    const unreported = ends.some((e) => e.unreported);
    const stopped = ends.find((e) => e.status === 'stopped');
    if (stopped) return plain(stopped);
    // WHY everyone on the card, a sub-agent's own sub-agents too: that is where the person said No.
    const all = [...this.children.values()].filter((c) => c.launch === launch);
    const refused = all.filter((c) => [...this.refusals].some((row) => row.startsWith(`${c.id}:`)));
    if (refused.length) {
      if (refused.length === all.length && !all.some((c) => this.worked.has(c.id))) return { status: 'stopped', ending: 'not-run', summary: AGY_SAID_NO };
      return { status: 'ended', ending: 'partly-run', summary: `You said No to one of its steps.${unreported && !said ? ' It ended without a report.' : ''}` };
    }
    // WHY after a No and in the same shape: agy treats an unanswered approval as "did not run", like a No, but the reason differs.
    const timedOut = all.filter((c) => [...this.unanswered].some((row) => row.startsWith(`${c.id}:`)));
    if (timedOut.length) {
      if (timedOut.length === all.length && !all.some((c) => this.worked.has(c.id))) return { status: 'stopped', ending: 'not-run', summary: AGY_NO_ANSWER };
      return { status: 'ended', ending: 'partly-run', summary: `One of its steps was not run: no answer came in time.${unreported && !said ? ' It ended without a report.' : ''}` };
    }
    if (ends[0].unheard) return { status: 'ended', ending: 'unheard', summary: AGY_UNHEARD };
    if (unreported) return { status: 'ended', ending: 'no-report', summary: said ? 'Did not say whether it finished.' : 'Ended without a report.' };
    return plain(ends[0]);
  }

  private replayWaiting(): void {
    if (!this.waiting.length) return;
    const reports = this.waiting;
    this.waiting = [];
    this.waitingChars = 0;
    for (const report of reports) this.report(report);
  }

  private emitFor(child: Child, event: StampableEvent): void { this.emit(stampSubagent(event, child.launch.callId, child.id) as TranscriptEvent); }

  private event<T extends TranscriptEvent['type']>(type: T, data: Extract<TranscriptEvent, { type: T }>['data']): TranscriptEvent {
    return { type, sessionId: this.sessionId, uuid: randomUUID(), timestamp: Date.now(), data } as TranscriptEvent;
  }
}

const sizeOf = (r: AgyReport): number => (r.result?.length ?? 0) + JSON.stringify(r.call?.args ?? {}).length;

type BackgroundTaskEnd = Extract<TranscriptEvent, { type: 'background-task' }>['data']['backgroundTask'];
type ToolResult = Extract<TranscriptEvent, { type: 'tool-result' }>;
/** WHY ACP's own text wins: the day Antigravity sends search results itself, ours must not replace them. */
function withExtra(event: ToolResult, { result, ...marks }: Extra): ToolResult {
  return { ...event, data: { ...event.data, toolResult: event.data.toolResult || result || '', ...marks } };
}

/** `manage_task` -> `Manage task`: a hook gives no title for a step, ACP would. */
const words = (name: string): string => { const s = name.replace(/_/g, ' '); return s.charAt(0).toUpperCase() + s.slice(1); };

/** An edit's old and new text, which ACP carries as a diff and a hook as arguments. Not sent as a diff: its line numbers would be invented. */
function withEditText(event: TranscriptEvent, args: Record<string, unknown>): TranscriptEvent {
  if (event.type !== 'tool-use' || event.data.toolName !== 'Edit' || typeof args.Target !== 'string' || 'old_string' in event.data.toolInput) return event;
  return { ...event, data: { ...event.data, toolInput: { ...event.data.toolInput, old_string: args.Target, new_string: str(args.Replacement) } } };
}
