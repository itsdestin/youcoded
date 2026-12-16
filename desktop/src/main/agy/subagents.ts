// What Antigravity's sub-agents are doing, put on the call that started them (Task 11). Two sources describe one chat: ACP (always
// there, but silent about a sub-agent's own work) and the reporter plugin's reports (report-channel.ts; may be late, doubled, out of
// order or missing). Every event of the chat passes `fromAcp`, every report `report`, and out come the events the chat already knows
// how to draw: the stamped child events and `background-task` ends of a Claude Code helper. With no reports, `fromAcp` changes nothing.
import { randomUUID } from 'node:crypto';
import { stampSubagent, type StampableEvent, type TranscriptEvent } from '../../shared/types';
import { AcpTranslator } from './acp-translator';
import type { AcpToolCallFields } from './acp-types';
import type { AgyReport } from './report-channel';

/** Who asks, when a permission ask comes from a sub-agent (the `specialist` field of a PermissionRequest). */
export interface AgyAskOwner { childId: string; agentType: string; title: string; parentToolCallId: string }

type EndStatus = 'completed' | 'failed' | 'stopped';
interface Child {
  id: string;
  launch: Launch;
  /** Started by another sub-agent: it shows on the same card, but the card does not wait for it. */
  nested: boolean;
  ended?: { status: EndStatus; summary?: string };
  /** The last thing it sent to the agent that started it: its final report once it has ended. */
  message?: string;
  /** Its steps by row id. `guessed` = closed because the agent ended; a real result may still replace that. */
  rows: Map<string, 'open' | 'closed' | 'guessed'>;
}
/** One `invoke_subagent` call of the main agent. Google documents that one call can start several sub-agents; they share its card. */
interface Launch { callId: string; args: Record<string, unknown>; children: Child[]; /** The call the next end answers: the launch, or the message that woke a finished sub-agent. */ latestCallId: string; lastEnd?: string }
/** What a report adds to a call of the main agent that ACP draws. */
type Extra = { result?: string; backgroundTaskId?: string; resumedTaskId?: string };

const MAX_WAITING = 200;
const MAX_WAITING_CHARS = 2_000_000;
const CHILD_ID = /"conversationId":\s*"([0-9a-f-]{36})"/g;
const LIMITS = new Set(['MAX_INVOCATIONS', 'MAX_FORCED_INVOCATIONS', 'MAX_TOKEN_BUDGET_EXCEEDED']);
/** ACP's `kind` for the tool names a hook gives (as recorded); ACP sends it, hooks do not. Anything else is `other`. */
const KINDS: Record<string, string> = { read_file: 'read', write_file: 'edit', edit_file: 'edit', run_command: 'execute', call_mcp_tool: 'execute', search_web: 'search' };

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
/** `invoke_subagent` took {Prompt, Role, TypeName} in every recording; Google's page shows a `Subagents` list of the same. */
function specOf(args: Record<string, unknown>, index: number): Record<string, unknown> {
  const list = args.Subagents;
  return Array.isArray(list) && list[index] && typeof list[index] === 'object' ? list[index] as Record<string, unknown> : args;
}

export class AgySubagents {
  private readonly children = new Map<string, Child>();
  /** The main agent's calls that ACP has drawn. A report adds to a call only once it is on screen. */
  private readonly drawn = new Map<string, 'open' | 'empty' | 'answered' | 'failed'>();
  /** Result text of this turn's answered calls: adding a mark to a card sends its result again, which must not blank it. Emptied as the turn ends. */
  private readonly texts = new Map<string, string>();
  private readonly extras = new Map<string, Extra>();
  /** Reports that cannot be shown yet (see `hold`). Bounded; dropped as the turn ends. */
  private waiting: AgyReport[] = [];
  private waitingChars = 0;
  private readonly translator: AcpTranslator;
  /** How the last turn ended, until the next message. WHY: a report that arrives after the end must not open something nothing will close. */
  private turnEnd: 'completed' | 'stopped' | null = null;

  constructor(private readonly sessionId: string, private readonly emit: (event: TranscriptEvent) => void) {
    // WHY a translator of its own: a sub-agent's step gets the same name, input and result text as the main agent's, from the same code.
    this.translator = new AcpTranslator({ sessionId });
  }

  // ── from ACP ──────────────────────────────────────────────────────────────────────────────────────────────────────
  /** One translated event on its way to the chat. Emits it, or what it becomes. */
  fromAcp(event: TranscriptEvent): void {
    switch (event.type) {
      case 'tool-use': {
        const id = event.data.toolUseId;
        const child = this.childOfRow(id);
        if (child) { this.openRow(child, id, event); return; }
        if (!this.drawn.has(id)) this.drawn.set(id, 'open');
        this.emit(event);
        this.replayWaiting();
        return;
      }
      case 'tool-result': {
        const id = event.data.toolUseId;
        const child = this.childOfRow(id);
        if (child) { this.closeRow(child, id, event); return; }
        const extra = event.data.isError ? undefined : this.extras.get(id);
        const full = extra ? withExtra(event, extra) : event;
        if (full.data.toolResult) this.texts.set(id, full.data.toolResult);
        this.drawn.set(id, full.data.isError ? 'failed' : full.data.toolResult ? 'answered' : 'empty');
        this.emit(full);
        return;
      }
      // WHY the end of a turn settles sub-agents: agy answers a prompt only once they are all done (recording h-sub), so one still
      // open here lost its last report or was stopped. A late real report still corrects it.
      case 'turn-complete': this.endTurn(event.data.stopReason === 'end_turn' ? 'completed' : 'stopped'); break;
      case 'user-interrupt': case 'session-error': this.endTurn('stopped'); break;
      case 'user-message': this.turnEnd = null; break;
      default: break;
    }
    this.emit(event);
  }

  /** The sub-agent behind an ask, from its tool call id `<child>:<call>`. Undefined = draw the ask as the main agent's, as without reports. */
  ownerOf(toolUseId: string): AgyAskOwner | undefined {
    const child = this.childOfRow(toolUseId);
    if (!child) return undefined;
    const spec = specOf(child.launch.args, Math.max(0, child.launch.children.indexOf(child)));
    return { childId: child.id, agentType: str(spec.TypeName) || 'subagent', title: str(spec.Role) || 'A subagent', parentToolCallId: child.launch.callId };
  }

  private endTurn(how: 'completed' | 'stopped'): void {
    this.settle(how);
    this.turnEnd = how;
    this.texts.clear();
  }

  /** End every sub-agent still running: the turn ended, or the chat's process did. */
  settle(status: 'completed' | 'stopped'): void {
    for (const child of this.children.values()) if (!child.ended) this.end(child, { status });
    this.waiting = [];
    this.waitingChars = 0;
  }

  /** WHY a known child only, and not one whose step is already drawn on its own: a step must not move or double halfway through. */
  private childOfRow(rowId: string): Child | undefined {
    const colon = rowId.indexOf(':');
    if (colon < 0 || this.drawn.has(rowId)) return undefined;
    return this.children.get(rowId.slice(0, colon));
  }

  // ── from the reporter plugin ──────────────────────────────────────────────────────────────────────────────────────
  report(report: AgyReport): void {
    if (report.conversation === report.root) { this.fromMainAgent(report); return; }
    const child = this.children.get(report.conversation);
    if (child && this.drawn.has(child.launch.callId)) this.fromChild(child, report);
    else this.hold(report); // we do not know yet whose it is, or its card is not on screen
  }

  private hold(report: AgyReport): void {
    const chars = (report.result?.length ?? 0) + JSON.stringify(report.call?.args ?? {}).length;
    if (this.waiting.length >= MAX_WAITING || this.waitingChars + chars > MAX_WAITING_CHARS) return;
    this.waiting.push(report);
    this.waitingChars += chars;
  }

  private fromMainAgent(report: AgyReport): void {
    const call = report.call;
    if (report.event !== 'PostToolUse' || !call || report.error || this.extras.has(call.id)) return;
    if (call.name === 'search_web' && report.result) this.add(call.id, { result: report.result });
    if (call.name === 'invoke_subagent') this.startChildren(call, report.result ?? '');
    if (call.name === 'send_message') this.wake(this.children.get(str(call.args.Recipient)), call.id);
  }

  private startChildren(call: NonNullable<AgyReport['call']>, result: string, startedBy?: Child): void {
    const launch: Launch = startedBy?.launch ?? { callId: call.id, latestCallId: call.id, args: call.args, children: [] };
    for (const [, id] of result.matchAll(CHILD_ID)) {
      if (this.children.has(id)) continue;
      const child: Child = { id, launch, nested: !!startedBy, rows: new Map() };
      this.children.set(id, child);
      if (!startedBy) launch.children.push(child);
    }
    if (!startedBy && launch.children.length) {
      this.add(call.id, { backgroundTaskId: launch.children[0].id });
    }
    this.replayWaiting();
    if (this.turnEnd) this.settle(this.turnEnd); // this report came after the turn had ended
  }

  /** The main agent wrote to a sub-agent that had finished: it works again. (Documented by Google; not in our recordings.) */
  private wake(child: Child | undefined, callId: string): void {
    if (!child?.ended || this.turnEnd) return;
    child.ended = undefined;
    child.message = undefined;
    if (child.nested) return;
    child.launch.latestCallId = callId;
    child.launch.lastEnd = undefined;
    this.add(callId, { resumedTaskId: child.launch.children[0].id });
  }

  /** Put something on a main-agent call: with ACP's own result when that is still to come, else as a second result for the same card. */
  private add(callId: string, extra: Extra): void {
    this.extras.set(callId, extra);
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
      this.end(child, error || reason === 'ERROR' ? { status: 'failed', summary: error ?? 'Antigravity reported an error.' }
        : LIMITS.has(reason) ? { status: 'failed', summary: 'Antigravity stopped it at a limit.' }
        : { status: reason === 'USER_CANCELED' ? 'stopped' : 'completed' });
      return;
    }
    const call = report.call;
    if (!call) return;
    const row = `${child.id}:${call.id}`;
    if (this.drawn.has(row)) return; // ACP drew this step on its own before we knew whose it was
    // WHY words, not a step: what a sub-agent sends to the agent that started it is its answer.
    if (call.name === 'send_message' && this.isParentOf(str(call.args.Recipient), child, report.root)) { this.say(child, row, str(call.args.Message)); return; }
    const done = report.event === 'PostToolUse';
    if (!done && child.ended) return; // a start that came after the end would spin for ever; its result report draws the whole step
    const failed = !!report.error;
    const output = report.error ?? report.result ?? '';
    const update: AcpToolCallFields & { sessionUpdate: string } = {
      sessionUpdate: 'tool_call', toolCallId: row, name: call.name, args: call.args, rawInput: call.args, kind: KINDS[call.name] ?? 'other',
      title: words(call.name), status: !done ? 'in_progress' : failed ? 'failed' : 'completed',
      ...(done ? { content: [{ type: 'content', content: { type: 'text', text: output } }] } : {}),
    } as AcpToolCallFields & { sessionUpdate: string };
    for (const event of this.translator.update({ sessionId: this.sessionId, update } as Parameters<AcpTranslator['update']>[0]).events) {
      if (event.type === 'tool-use') this.openRow(child, row, withEditText(event, call.args));
      else if (event.type === 'tool-result') this.closeRow(child, row, event);
    }
    if (done && !failed && call.name === 'invoke_subagent') this.startChildren(call, report.result ?? '', child);
  }

  private isParentOf(recipient: string, child: Child, root: string): boolean {
    return child.nested ? recipient === root || this.children.has(recipient) : recipient === root;
  }

  private say(child: Child, row: string, message: string): void {
    if (!message || child.rows.has(row)) return;
    child.rows.set(row, 'closed');
    child.message = message;
    this.emitFor(child, this.event('assistant-text', { text: message }) as StampableEvent);
    if (child.ended) this.endLaunch(child.launch); // the Stop report overtook it
  }

  private openRow(child: Child, row: string, event: TranscriptEvent): void {
    if (child.rows.has(row)) return;
    child.rows.set(row, 'open');
    this.emitFor(child, event as StampableEvent);
  }

  private closeRow(child: Child, row: string, event: TranscriptEvent): void {
    if (child.rows.get(row) === 'closed') return;
    child.rows.set(row, 'closed');
    this.emitFor(child, event as StampableEvent);
  }

  private end(child: Child, how: NonNullable<Child['ended']>): void {
    child.ended = how;
    for (const [row, state] of child.rows) {
      if (state !== 'open') continue;
      child.rows.set(row, 'guessed');
      // WHY an error only when it was stopped: a finished sub-agent's step did end, we were just not told how.
      const stopped = how.status !== 'completed';
      this.emitFor(child, this.event('tool-result', { toolUseId: row, toolResult: stopped ? 'This step did not finish.' : '', isError: stopped }) as StampableEvent);
    }
    if (!child.nested) this.endLaunch(child.launch);
  }

  /** Tell the card how its work ended, once every sub-agent of the call has; again only if a later report changes the answer. */
  private endLaunch(launch: Launch): void {
    if (launch.children.some((c) => !c.ended)) return;
    const ends = launch.children.map((c) => c.ended!);
    const worst = ends.find((e) => e.status === 'failed') ?? ends.find((e) => e.status === 'stopped') ?? ends[0];
    const result = launch.children.map((c) => c.message).filter(Boolean).join('\n\n');
    const backgroundTask = { taskIds: [launch.children[0].id], ...worst, ...(result ? { result } : {}) };
    const key = JSON.stringify(backgroundTask);
    if (launch.lastEnd === key) return;
    launch.lastEnd = key;
    this.emit(this.event('background-task', { toolUseId: launch.latestCallId, backgroundTask }));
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
