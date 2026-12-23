// One Antigravity chat as a person sees it: lines go through the real translator, the real permission publisher and the chat reducer.
// Shared by the card and approval tests.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { AcpTranslator } from '../../src/main/agy/acp-translator';
import { AgyPermissions, type AgyPermissionDeps } from '../../src/main/agy/permissions';
import { ownFilesOf } from '../../src/main/agy/own-files';
import { AgySubagents } from '../../src/main/agy/subagents';
import { helperAsksOf } from '../../src/renderer/utils/specialist-cards';
import { AgyQuestions, parseQuestionForm } from '../../src/main/agy/questions';
import type { AcpPromptResult, AcpToolCallFields } from '../../src/main/agy/acp-types';
import { chatReducer } from '../../src/renderer/state/chat-reducer';
import { eventToAction } from '../../src/renderer/state/transcript-event-actions';
import { hookEventToAction } from '../../src/renderer/state/hook-dispatcher';
import type { ChatState } from '../../src/renderer/state/chat-types';
import type { HookEvent, ToolCallState, TranscriptEvent } from '../../src/shared/types';
import type { AgyRecording, RecordedLine } from './agy-replay';

// WHY: recordings use `/home/user`, and on macOS `/home` is a network mount where a missing path can take 30 s. Answer ENOENT at once.
if (process.platform === 'darwin') {
  const missing = (p: unknown): boolean => /^\/home(?:\/|$)/.test(String(p));
  const gone = (p: unknown): never => { throw Object.assign(new Error(`ENOENT: no such file or directory, '${String(p)}'`), { code: 'ENOENT' }); };
  const { lstatSync } = fs; const { native } = fs.realpathSync;
  fs.realpathSync.native = ((p: fs.PathLike, o?: never) => (missing(p) ? gone(p) : native(p, o))) as typeof native;
  Object.assign(fs, { lstatSync: (p: fs.PathLike, o?: never) => (missing(p) ? gone(p) : lstatSync(p, o)) });
  syncBuiltinESMExports(); // also for `import * as fs`, which guards.ts uses
}

export const S = 'yc';
// WHY read here and not through the replay helper: it resolves files from `import.meta.url`, which is not a file address under jsdom.
export const recordedLines = (name: AgyRecording): RecordedLine[] =>
  fs.readFileSync(path.join(__dirname, '../fixtures/agy', `${name}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as RecordedLine);
export const call = (over: Partial<AcpToolCallFields>): AcpToolCallFields => ({ toolCallId: 'c', status: 'in_progress', ...over });

/** One chat fed line by line. `asks` holds every card as it stood when it was asked about. */
export class Chat {
  state: ChatState = chatReducer(new Map() as ChatState, { type: 'SESSION_INIT', sessionId: S } as never);
  asks: ToolCallState[] = [];
  /** Our card id for each of agy's numbered asks. */
  readonly askIds = new Map<unknown, string>();
  events: TranscriptEvent[] = [];
  private n = 0;
  private readonly asked = new Map<unknown, string>();
  readonly translator = new AcpTranslator({ sessionId: S, now: () => 5, newUuid: () => `u${++this.n}`, model: 'm', ownFile: ownFilesOf('/home/user/agy/work', '/home/user') }); // the recordings' home
  /** How an ask for one of YouCoded's own tools is judged (agy/app-tools.ts). Default: none of them is ours. */
  judge: NonNullable<AgyPermissionDeps['appTools']>['judge'] = () => null;
  private readonly published: HookEvent[] = [];
  private readonly permissions = new AgyPermissions({
    answer: () => true, hook: (e) => { this.published.push(e); }, cwdOf: () => '/home/user/agy/work', rulesFor: async () => [], remember: async () => undefined,
    appTools: { judge: (sessionId, ask) => this.judge(sessionId, ask), answered: () => undefined, expired: () => undefined },
  });

  /** Every event passes the sub-agent tracker, as in the host. Without reports it must change nothing. */
  readonly subagents = new AgySubagents(S, (e) => {
    this.events.push(e);
    for (const a of eventToAction(e, { live: true })) this.state = chatReducer(this.state, a);
  }, undefined, ownFilesOf('/home/user/agy/work', '/home/user'));
  apply(events: TranscriptEvent[]): void { for (const e of events) this.subagents.fromAcp(e); }

  async ask(id: string | number, params: unknown): Promise<ToolCallState> {
    const { events, side } = this.translator.permissionRequest(id, params as never);
    this.apply(events);
    const before = this.published.length;
    for (const s of side) if (s.kind === 'permission') { this.asked.set(id, s.ask.toolUseId); this.askIds.set(id, s.ask.requestId); }
    for (const s of side) if (s.kind === 'permission') await this.permissions.onAsk(S, { ...s.ask, specialist: this.subagents.ownerOf(s.ask.toolUseId) });
    const event = this.published[before];
    this.state = chatReducer(this.state, hookEventToAction(event)!);
    const card = this.waiting().find((c) => c.requestId === event.payload._requestId)!;
    this.asks.push(card);
    return card;
  }

  /** agy asks its multiple-choice question; returns the id of the card that has the buttons. */
  question(id: string, toolCallId: string | undefined, form: unknown): string {
    const { events, ask } = this.translator.questionRequest(id, toolCallId, parseQuestionForm(form)!);
    this.apply(events);
    new AgyQuestions({ answer: () => true, hook: (e) => { this.state = chatReducer(this.state, hookEventToAction(e)!); } }).onAsk(S, { ...ask, specialist: this.subagents.ownerOf(ask.toolUseId) });
    const card = this.waiting().find((c) => c.requestId === ask.requestId)!;
    if (card.toolUseId !== ask.toolUseId) throw new Error(`the question's buttons are on ${card.toolUseId}, not on its own card ${ask.toolUseId}`);
    return card.toolUseId;
  }

  async play(lines: RecordedLine[]): Promise<void> {
    const prompts = new Set<unknown>();
    for (const { dir, msg } of lines) {
      if (dir === 'out' && msg.method === 'session/prompt') { prompts.add(msg.id); this.translator.beginPrompt(); }
      else if (dir === 'out' && msg.result && msg.id !== undefined) {
        this.state = chatReducer(this.state, { type: 'PERMISSION_RESPONDED', sessionId: S, requestId: this.askIds.get(msg.id)! } as never);
        if ((msg.result as { outcome?: { optionId?: string } }).outcome?.optionId === 'deny') this.subagents.refused(this.asked.get(msg.id)!); // as the host does
      } else if (dir !== 'in') continue;
      else if (msg.method === 'session/update') this.apply(this.translator.update(msg.params as never).events);
      else if (msg.method === 'session/request_permission') await this.ask(msg.id!, msg.params);
      else if (msg.result && prompts.has(msg.id)) this.apply(this.translator.endPrompt(msg.result as AcpPromptResult).events);
    }
  }

  /** One tool message from agy. */
  tell(over: Partial<AcpToolCallFields>): void {
    this.apply(this.translator.update({ sessionId: 's', update: { sessionUpdate: 'tool_call_update', ...call(over) } as never }).events);
  }

  /** What the bottom of the chat shows (ChatView): the chat's own open asks, then those inside a sub-agent's card. */
  waiting(): ToolCallState[] { return [...this.cards().filter((c) => c.status === 'awaiting-approval' && c.requestId), ...helperAsksOf(this.state.get(S)!.toolCalls)]; }

  cards(): ToolCallState[] { return [...this.state.get(S)!.toolCalls.values()]; }
  named(name: string): ToolCallState[] { return this.cards().filter((c) => c.toolName === name); }
}
export async function played(name: AgyRecording): Promise<Chat> { const chat = new Chat(); await chat.play(recordedLines(name)); return chat; }
