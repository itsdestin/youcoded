// @vitest-environment jsdom
// What a person reads on an Antigravity card, above all before they approve one. Recordings of real agy 1.5.32 go through the real
// translator, the real permission publisher, the chat reducer and the real ToolCard. Shapes marked "not recorded" are from the tool's
// name and agy's own program text only.
import '@testing-library/jest-dom/vitest';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { AcpTranslator, toolShape } from '../src/main/agy/acp-translator';
import { AgyPermissions } from '../src/main/agy/permissions';
import { AgyQuestions, parseQuestionForm } from '../src/main/agy/questions';
import type { AcpPromptResult, AcpToolCallFields } from '../src/main/agy/acp-types';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { eventToAction } from '../src/renderer/state/transcript-event-actions';
import { hookEventToAction } from '../src/renderer/state/hook-dispatcher';
import { ChatProvider } from '../src/renderer/state/chat-context';
import ToolCard from '../src/renderer/components/ToolCard';
import type { ChatState } from '../src/renderer/state/chat-types';
import type { HookEvent, ToolCallState, TranscriptEvent } from '../src/shared/types';
import type { AgyRecording, RecordedLine } from './helpers/agy-replay';

const S = 'yc';
// WHY read here and not through the replay helper: it resolves files from `import.meta.url`, which is not a file address under jsdom.
const recordedLines = (name: AgyRecording): RecordedLine[] =>
  fs.readFileSync(path.join(__dirname, 'fixtures/agy', `${name}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as RecordedLine);
beforeEach(() => { (window as any).claude = { session: { respondToPermission: vi.fn() }, remote: { broadcastAction: vi.fn() } }; });
afterEach(() => { cleanup(); delete (window as any).claude; });

/** One chat fed line by line. `asks` holds every card as it stood when it was asked about. */
class Chat {
  state: ChatState = chatReducer(new Map() as ChatState, { type: 'SESSION_INIT', sessionId: S } as never);
  asks: ToolCallState[] = [];
  events: TranscriptEvent[] = [];
  private n = 0;
  readonly translator = new AcpTranslator({ sessionId: S, now: () => 5, newUuid: () => `u${++this.n}`, model: 'm' });
  private readonly published: HookEvent[] = [];
  private readonly permissions = new AgyPermissions({
    answer: () => true, hook: (e) => { this.published.push(e); }, cwdOf: () => '/home/user/agy/work', rulesFor: async () => [], remember: async () => undefined,
  });

  apply(events: TranscriptEvent[]): void {
    this.events.push(...events);
    for (const e of events) for (const a of eventToAction(e, { live: true })) this.state = chatReducer(this.state, a);
  }

  async ask(id: string | number, params: unknown): Promise<ToolCallState> {
    const { events, side } = this.translator.permissionRequest(id, params as never);
    this.apply(events);
    const before = this.published.length;
    for (const s of side) if (s.kind === 'permission') await this.permissions.onAsk(S, s.ask);
    const event = this.published[before];
    this.state = chatReducer(this.state, hookEventToAction(event)!);
    const card = this.cards().find((c) => c.requestId === event.payload._requestId)!;
    this.asks.push(card);
    return card;
  }

  /** agy asks its multiple-choice question; returns the id of the card that has the buttons. */
  question(id: string, toolCallId: string | undefined, form: unknown): string {
    const { events, ask } = this.translator.questionRequest(id, toolCallId, parseQuestionForm(form)!);
    this.apply(events);
    new AgyQuestions({ answer: () => true, hook: (e) => { this.state = chatReducer(this.state, hookEventToAction(e)!); } }).onAsk(S, ask);
    const card = this.cards().find((c) => c.status === 'awaiting-approval' && c.requestId === ask.requestId)!;
    expect(card.toolUseId).toBe(ask.toolUseId);
    return card.toolUseId;
  }

  async play(lines: RecordedLine[]): Promise<void> {
    const prompts = new Set<unknown>();
    for (const { dir, msg } of lines) {
      if (dir === 'out' && msg.method === 'session/prompt') { prompts.add(msg.id); this.translator.beginPrompt(); }
      else if (dir === 'out' && msg.result && msg.id !== undefined) {
        this.state = chatReducer(this.state, { type: 'PERMISSION_RESPONDED', sessionId: S, requestId: `agy:${S}:${msg.id}` } as never);
      } else if (dir !== 'in') continue;
      else if (msg.method === 'session/update') this.apply(this.translator.update(msg.params as never).events);
      else if (msg.method === 'session/request_permission') await this.ask(msg.id!, msg.params);
      else if (msg.result && prompts.has(msg.id)) this.apply(this.translator.endPrompt(msg.result as AcpPromptResult).events);
    }
  }

  cards(): ToolCallState[] { return [...this.state.get(S)!.toolCalls.values()]; }
  named(name: string): ToolCallState[] { return this.cards().filter((c) => c.toolName === name); }
}
async function played(name: AgyRecording): Promise<Chat> { const chat = new Chat(); await chat.play(recordedLines(name)); return chat; }
const draw = (tool: ToolCallState) => render(<ChatProvider><ToolCard tool={tool} sessionId={S} /></ChatProvider>).container.textContent!;
const call = (over: Partial<AcpToolCallFields>): AcpToolCallFields => ({ toolCallId: 'c', status: 'in_progress', ...over });

describe('before a person approves', () => {
  it('a server tool names the server, the tool and its arguments, on one card', async () => {
    const chat = await played('mcp');
    expect(chat.asks).toHaveLength(1);
    expect(chat.asks[0]).toMatchObject({ toolName: 'mcp__demo__send_link', input: { url: 'https://example.com' }, status: 'awaiting-approval' });
    expect(chat.cards().filter((c) => c.toolName.startsWith('mcp__'))).toHaveLength(1); // the ask found the tool's own card
    const text = draw(chat.asks[0]);
    expect(text).toContain('Demo: Send Link');
    expect(text).toContain('"url": "https://example.com"');
    expect(screen.getByRole('button', { name: 'Yes' })).toBeInTheDocument();
  });

  it('a server tool loaded up front reads the same way', async () => {
    const chat = await played('daemon');
    const ask = chat.asks.find((a) => a.toolName.startsWith('mcp__'))!;
    expect(ask).toMatchObject({ toolName: 'mcp__eagerdemo__send_link', input: { url: 'https://example.com' } });
    expect(draw(ask)).toContain('Eagerdemo: Send Link');
  });

  it('every ask on record shows something to decide on, and nothing internal', async () => {
    for (const name of ['code', 'mcp', 'misc', 'sub', 'h-sub', 'daemon', 'plan-all'] as const) {
      const chat = await played(name);
      for (const ask of chat.asks) {
        expect(Object.values(ask.input).some((v) => v !== ''), `${name} ${ask.toolName}`).toBe(true);
        if ('command' in ask.input) expect(ask.input.command, name).toBeTruthy();
      }
      for (const card of chat.cards()) {
        expect(card.toolUseId, name).not.toMatch(/^perm-/); // no ask ended up on a second, made-up card
        expect(Object.keys(card.input), name).not.toEqual(expect.arrayContaining([expect.stringMatching(/rawInput|agyTool|toolSummary/)]));
      }
    }
  });

  it('an ask we do not recognise shows the tool name and its raw arguments', async () => {
    const toolCall = call({ name: 'launch_rocket', kind: 'execute', title: 'Run launch_rocket', rawInput: { Target: 'moon', Crew: 3 } });
    const card = await new Chat().ask(1, { sessionId: 's', toolCall, options: [] });
    const text = draw(card);
    expect(text).toMatch(/launch.?rocket/i);
    expect(text).toContain('"Target": "moon"');
    expect(text).toContain('"Crew": 3');
  });

  it('a command with no command in it is not drawn as one', async () => {
    const card = await new Chat().ask(1, { sessionId: 's', toolCall: call({ name: 'run_command', kind: 'execute', title: 'sudo reboot', rawInput: {} }), options: [] });
    expect(card).toMatchObject({ toolName: 'run_command', input: { title: 'sudo reboot' } });
    expect(draw(card)).toContain('sudo reboot');
  });

  it('a server tool cannot hide the end of its name, and arguments that are not an object are still shown', () => {
    expect(toolShape(call({ name: 'call_mcp_tool', kind: 'execute', rawInput: { ServerName: 'db', ToolName: 'delete__all', Arguments: '{"x":1}' } })))
      .toEqual({ toolName: 'mcp__db__delete_all', toolInput: { arguments: '{"x":1}' } });
    expect(toolShape(call({ name: 'call_mcp_tool', kind: 'execute', rawInput: { ToolName: 'x' } }))).toEqual({ toolName: 'call_mcp_tool', toolInput: { ToolName: 'x' } });
  });

  it('an edit shows the change itself before it is approved', async () => {
    const asked = (await played('code')).named('Edit')[0];
    expect(asked.input.old_string).toBeTruthy();
    expect(asked.input.new_string).toBeTruthy();
    expect(String(asked.input.old_string)).not.toContain('def '.repeat(3)); // the changed piece, not the whole file
  });
});

describe('tools drawn as the cards the app already has', () => {
  it('update_steps is one task list that moves along, not five cards', async () => {
    const chat = await played('code');
    const lists = chat.named('TodoWrite');
    expect(recordedLines('code').filter((l) => JSON.stringify(l.msg).includes('"tool_call","') && JSON.stringify(l.msg).includes('update_steps')).length).toBeGreaterThan(1);
    expect(lists).toHaveLength(1);
    const todos = lists[0].input.todos as Array<{ content: string; status: string }>;
    expect(todos.length).toBeGreaterThan(0);
    expect(todos.every((t) => t.content && t.status === 'completed')).toBe(true);
    expect(lists[0].status).toBe('complete');
  });

  it('a new turn starts a new task list', () => {
    const chat = new Chat();
    for (const id of ['a', 'b']) {
      chat.translator.beginPrompt();
      chat.apply(chat.translator.update({ sessionId: 's', update: { sessionUpdate: 'tool_call', ...call({ toolCallId: id, name: 'update_steps', status: 'completed', rawInput: { steps: [{ title: id, status: 'in_progress' }, { title: 'z', status: 'pending' }] } }) } as never }).events);
      chat.apply(chat.translator.endPrompt({ stopReason: 'end_turn' }).events);
    }
    expect(chat.named('TodoWrite').map((c) => c.input.todos)).toEqual(['a', 'b'].map((id) => [{ content: id, status: 'in_progress' }, { content: 'z', status: 'pending' }]));
  });

  it('each invoke_subagent is one sub-agent card, keyed by agy\'s own call id', async () => {
    const chat = await played('sub');
    const calls = new Set(JSON.stringify(recordedLines('sub')).match(/"toolCallId":"call_\d+","name":"invoke_subagent"/g));
    expect(calls.size).toBeGreaterThan(0);
    expect(chat.named('Agent')).toHaveLength(calls.size);
    for (const agent of chat.named('Agent')) {
      expect(agent.toolUseId).toMatch(/^call_\d+$/);
      for (const key of ['description', 'prompt', 'subagent_type']) expect(agent.input[key], key).toBeTruthy();
    }
  });

  it('gives the rest a plain name', () => {
    const shape = (name: string, rawInput: Record<string, unknown> = {}) => toolShape(call({ name, kind: 'other', title: `Run ${name}`, rawInput }));
    expect(shape('send_message', { Recipient: 'r', Message: 'hi' })).toEqual({ toolName: 'SendMessage', toolInput: { to: 'r', message: 'hi' } });
    expect(shape('manage_task', { Action: 'list' })).toEqual({ toolName: 'BashOutput', toolInput: {} });
    expect(shape('manage_task', { Action: 'kill', TaskId: 't' })).toEqual({ toolName: 'TaskStop', toolInput: { task_id: 't' } });
    expect(shape('list_resources', { ServerName: 'demo' })).toEqual({ toolName: 'mcp__demo__list_resources', toolInput: {} });
    // Not recorded: names only.
    expect(shape('read_resource', { ServerName: 'demo', Uri: 'x://y' })).toEqual({ toolName: 'mcp__demo__read_resource', toolInput: { Uri: 'x://y' } });
    for (const name of ['define_subagent', 'manage_subagents', 'manage_task', 'schedule', 'generate_image', 'list_resources', 'read_resource']) {
      expect(shape(name, { Anything: 1, toolSummary: 's' }).toolName, name).not.toMatch(/_|^Run /);
      expect(shape(name, { Anything: 1, toolSummary: 's' }).toolInput, name).toEqual({ Anything: 1 });
    }
  });

  it('a generated picture is shown as a sent file (agy\'s own sentence; not recorded)', () => {
    const chat = new Chat();
    const result = (text: string) => chat.translator.update({ sessionId: 's', update: { sessionUpdate: 'tool_call', ...call({ toolCallId: text, name: 'generate_image', status: 'completed', content: [{ type: 'content', content: { type: 'text', text } }] as never }) } as never }).events;
    chat.apply(result('Generated image is saved at /home/user/agy/brain/red circle.png.'));
    expect(chat.named('SendUserFile').map((c) => c.input)).toEqual([{ files: ['/home/user/agy/brain/red circle.png'] }]);
    chat.apply(result('Generated image is saved at /etc/passwd.'));
    expect(chat.named('SendUserFile')).toHaveLength(1);
  });
});

describe('command output', () => {
  it('loses agy\'s wrapper and its terminal line endings, and a non-zero code fails the card', async () => {
    for (const name of ['code', 'web', 'misc', 'sub'] as const) {
      for (const card of (await played(name)).named('Bash')) {
        expect(`${card.response ?? ''}${card.error ?? ''}`, name).not.toMatch(/Command exited with code|Command output:|\r/);
      }
    }
    const runs = (await played('code')).named('Bash').filter((c) => c.input.command === 'python -m test_calc');
    expect(runs.map((c) => c.status)).toEqual(['failed', 'complete']);
    expect((await played('misc')).named('Bash').at(-1)!.response).toBe('finished\n');
  });

  it('a command that failed without printing anything says its code', () => {
    const chat = new Chat();
    chat.apply(chat.translator.update({ sessionId: 's', update: { sessionUpdate: 'tool_call', ...call({ kind: 'execute', status: 'completed', rawInput: { CommandLine: 'false' }, rawOutput: { output: 'Command exited with code 1.\n\n', exit_code: 1 } }) } as never }).events);
    expect(chat.named('Bash')[0]).toMatchObject({ status: 'failed', error: 'Exit code 1' });
  });
});

describe('when a turn ends with a tool still open', () => {
  it('a question agy never answered is closed plainly: not failed, not answered', async () => {
    const chat = await played('ask');
    const open = chat.cards().filter((c) => c.status === 'running' || c.status === 'awaiting-approval');
    expect(open).toEqual([]);
    const question = chat.named('AskUserQuestion')[0];
    expect(question).toMatchObject({ status: 'complete', response: 'The turn ended before this step reported a result.' });
  });

  it.each(['end_turn', 'max_tokens', 'refusal', 'something_new'])('closes it for stop reason %s, and a late real result still lands', (stopReason) => {
    const chat = new Chat();
    const update = (over: Partial<AcpToolCallFields>) => chat.apply(chat.translator.update({ sessionId: 's', update: { sessionUpdate: 'tool_call', ...call({ kind: 'read', name: 'view_file', rawInput: { Path: '/a' }, ...over }) } as never }).events);
    chat.translator.beginPrompt();
    update({});
    chat.apply(chat.translator.endPrompt({ stopReason } as AcpPromptResult).events);
    expect(chat.cards()[0].status).toBe('complete');
    update({ status: 'completed', rawOutput: 'the file' });
    expect(chat.cards()[0]).toMatchObject({ status: 'complete', response: 'the file' });
  });

  it('a command agy left running stays running past its turn, and stops when agy says so', async () => {
    const lines = recordedLines('daemon');
    const firstEnd = lines.findIndex((l) => l.dir === 'in' && (l.msg.result as { stopReason?: string } | undefined)?.stopReason);
    const chat = new Chat();
    await chat.play(lines.slice(0, firstEnd + 1));
    const sleeper = () => chat.named('Bash').find((c) => c.input.command === 'sleep 97')!;
    expect(sleeper()).toMatchObject({ status: 'complete', ccBackground: { status: 'running' } });
    // The rest of the same recording: agy's own manage_task kill.
    const rest = new Chat(); await rest.play(lines);
    expect(rest.named('Bash')[0].ccBackground).toMatchObject({ status: 'stopped' });
    expect(rest.named('TaskStop')).toHaveLength(1);
  });

  it('Stop: both commands of the cancelled turn are failed cards that say what Antigravity said', async () => {
    const chat = await played('cancel' as AgyRecording);
    expect(chat.named('Bash').map((c) => [c.input.command, c.status, c.ccBackground])).toEqual([['sleep 96', 'failed', undefined], ['sleep 60; echo x', 'failed', undefined]]);
    for (const card of chat.named('Bash')) expect(card.error).toContain('terminated by signal or canceled');
  });

  it('Stop also ends a command an earlier turn left running (agy kills those too)', () => {
    const chat = new Chat();
    const background = { kind: 'execute' as const, name: 'run_command', rawInput: { CommandLine: 'serve', IsDaemon: true } };
    const turn = (id: string, stopReason: string) => {
      chat.translator.beginPrompt();
      chat.apply(chat.translator.update({ sessionId: 's', update: { sessionUpdate: 'tool_call', ...call({ ...background, toolCallId: id }) } as never }).events);
      // The short form agy sends first (recorded: cancel.jsonl).
      if (stopReason === 'cancelled') chat.apply(chat.translator.update({ sessionId: 's', update: { sessionUpdate: 'tool_call_update', toolCallId: 'one', name: 'run_command', status: 'failed', title: 'serve' } as never }).events);
      chat.apply(chat.translator.endPrompt({ stopReason } as AcpPromptResult).events);
    };
    turn('one', 'end_turn');
    turn('two', 'cancelled');
    expect(chat.cards().map((c) => [c.toolUseId, c.status, c.ccBackground?.status])).toEqual([['one', 'complete', 'stopped'], ['two', 'failed', undefined]]);
  });

  it('agy ending takes its background commands with it', () => {
    const chat = new Chat();
    chat.translator.beginPrompt();
    chat.apply(chat.translator.update({ sessionId: 's', update: { sessionUpdate: 'tool_call', ...call({ kind: 'execute', rawInput: { CommandLine: 'serve', IsDaemon: true } }) } as never }).events);
    chat.apply(chat.translator.endPrompt({ stopReason: 'end_turn' }).events);
    chat.apply(chat.translator.stopBackground());
    expect(chat.cards()[0].ccBackground).toMatchObject({ status: 'stopped' });
  });
});

describe('a question beside the other card rules', () => {
  const form = recordedLines('ask-accept').find((l) => l.msg.method === 'elicitation/create')!.msg.params;
  const rawInput = { questions: [{ question: 'Do you prefer red or blue?', options: ['Red', 'Blue'] }] };
  const announce = (chat: Chat, over: Partial<AcpToolCallFields>) =>
    chat.apply(chat.translator.update({ sessionId: 's', update: { sessionUpdate: 'tool_call', ...call({ status: 'pending', ...over }) } as never }).events);

  it('never puts its buttons on a question card closed at the end of an earlier turn', async () => {
    const chat = await played('ask');
    const closed = chat.named('AskUserQuestion').map((c) => c.toolUseId);
    chat.translator.beginPrompt();
    expect(closed).not.toContain(chat.question('9', undefined, form));
    for (const id of closed) expect(chat.cards().find((c) => c.toolUseId === id)!.status).toBe('complete');
  });

  it('finds the card an approval only then named as the question', async () => {
    const chat = new Chat();
    announce(chat, { title: 'Run ask_question' });
    await chat.ask(1, { sessionId: 's', toolCall: call({ name: 'ask_question', rawInput }), options: [] });
    chat.state = chatReducer(chat.state, { type: 'PERMISSION_RESPONDED', sessionId: S, requestId: `agy:${S}:1` } as never);
    expect(chat.question('2', undefined, form)).toBe('c');
    expect(chat.cards()).toHaveLength(1);
  });

  it('keeps its buttons when an approval for the same call leaves the tool\'s name out', async () => {
    const chat = new Chat();
    announce(chat, { name: 'ask_question', rawInput });
    expect(chat.question('1', 'c', form)).toBe('c');
    await chat.ask(2, { sessionId: 's', toolCall: call({ title: 'Run ask_question' }), options: [] });
    expect(chat.cards().find((c) => c.toolUseId === 'c')).toMatchObject({ toolName: 'AskUserQuestion', status: 'awaiting-approval', requestId: `agy:${S}:1` });
  });

  it('is drawn once: its card does not also open to list the same question as arguments', () => {
    const chat = new Chat();
    announce(chat, { name: 'ask_question', rawInput });
    chat.question('1', 'c', form);
    draw(chat.cards()[0]);
    expect(screen.getByText('Blue')).toBeInTheDocument();
    expect(screen.queryByTestId('tool-card-body')).toBeNull();
  });
});
