// @vitest-environment jsdom
// What a person reads on an Antigravity card before approving: recordings of real agy 1.5.32 through the
// real translator, publisher, reducer and ToolCard. "Not recorded" shapes come from agy's program text.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { toolShape } from '../src/main/agy/acp-translator';
import type { AcpPromptResult, AcpToolCallFields } from '../src/main/agy/acp-types';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { CollapsedToolGroup } from '../src/renderer/components/AssistantTurnBubble';
import { ccRunFromCard, helperOutcome } from '../src/renderer/hooks/useSpecialists';
import { ChatProvider } from '../src/renderer/state/chat-context';
import ToolCard from '../src/renderer/components/ToolCard';
import type { ToolCallState } from '../src/shared/types';
import { Chat, S, call, played, recordedLines } from './helpers/agy-chat';

beforeEach(() => { (window as any).claude = { session: { respondToPermission: vi.fn() }, remote: { broadcastAction: vi.fn() } }; });
afterEach(() => { cleanup(); delete (window as any).claude; });

const draw = (tool: ToolCallState) => render(<ChatProvider><ToolCard tool={tool} sessionId={S} /></ChatProvider>).container.textContent!;
/** The same card, opened. */
const openedText = (tool: ToolCallState): string => { const { container } = render(<ChatProvider><ToolCard tool={tool} sessionId={S} /></ChatProvider>); fireEvent.click(container.querySelector('button')!); return container.textContent!; };

describe('before a person approves', () => {
  it('a server tool names the server, the tool and its arguments, on one card', async () => {
    const chat = await played('mcp');
    expect(chat.asks).toHaveLength(1);
    expect(chat.asks[0]).toMatchObject({ toolName: 'mcp__demo__send_link', input: { url: 'https://example.com' }, status: 'awaiting-approval' });
    expect(chat.cards().filter((c) => c.toolName.startsWith('mcp__'))).toHaveLength(1); // the ask found the tool's own card
    const text = draw(chat.asks[0]);
    expect(text).toContain('Demo: Send Link');
    expect(text).toContain('Addresshttps://example.com');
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
    expect(text).toContain('Targetmoon');
    expect(text).toContain('Crew3');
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

describe('a search that finds nothing', () => {
  const run = (CommandLine: string, output = 'Command exited with code 1.\n\nNo output from the command.', exit_code = 1) => {
    const chat = new Chat();
    chat.tell({ kind: 'execute', name: 'run_command', status: 'completed', rawInput: { CommandLine }, rawOutput: { output, exit_code } });
    return chat.cards()[0];
  };
  it.each(['grep -rn "TODO; or | not" .', 'rg foo src 2>/dev/null', '/usr/bin/grep x y', 'egrep "a|b" f'])('is not a failure: %s', (cmd) => {
    expect(run(cmd)).toMatchObject({ status: 'complete', response: 'No matches found' });
  });
  it.each(['cd x && grep y z', 'grep x y; false', 'grep "$(false)" y', 'python -m test', 'grep x y | wc', 'grep x y &\nfalse'])('stays a failure when it may be something else: %s', (cmd) => {
    expect(run(cmd)).toMatchObject({ status: 'failed', error: 'Exit code 1' });
  });
  it('stays a failure with another code or with output', () => {
    expect(run('grep x y', 'Command exited with code 2.\n\nCommand output:\ngrep: y: No such file', 2).status).toBe('failed');
    expect(run('grep x y', 'Command exited with code 1.\n\nCommand output:\nodd').status).toBe('failed');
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
    const chat = await played('cancel');
    expect(chat.named('Bash').map((c) => [c.input.command, c.status, c.ccBackground])).toEqual([['sleep 96', 'failed', undefined], ['sleep 60; echo x', 'failed', undefined]]);
    for (const card of chat.named('Bash')) expect(card.error).toContain('terminated by signal or canceled');
  });

  it('Stop leaves an earlier turn\'s background command to agy\'s own report', () => {
    const chat = new Chat();
    const serve = { kind: 'execute' as const, name: 'run_command', rawInput: { CommandLine: 'serve', IsDaemon: true } };
    const turn = (id: string, stopReason: string) => {
      chat.translator.beginPrompt();
      chat.tell({ ...serve, toolCallId: id });
      chat.apply(chat.translator.endPrompt({ stopReason } as AcpPromptResult).events);
    };
    turn('one', 'end_turn');
    turn('two', 'cancelled');
    const one = () => chat.cards().find((c) => c.toolUseId === 'one')!;
    expect(one().ccBackground).toMatchObject({ status: 'running' });
    chat.tell({ ...serve, toolCallId: 'one', status: 'completed', rawOutput: { output: 'Command exited with code 3.\n\nCommand output:\nboom', exit_code: 3 } });
    expect(one()).toMatchObject({ response: 'boom', ccBackground: { status: 'failed', exitCode: 3 } });
  });

  it('agy\'s short "failed" ends a background command, and the full report a moment later replaces it', () => {
    const chat = new Chat();
    const serve = { kind: 'execute' as const, name: 'run_command', rawInput: { CommandLine: 'serve', IsDaemon: true } };
    chat.translator.beginPrompt();
    chat.tell(serve);
    chat.apply(chat.translator.endPrompt({ stopReason: 'end_turn' }).events);
    chat.tell({ name: 'run_command', status: 'failed', title: 'serve' });
    expect(chat.cards()[0].ccBackground).toMatchObject({ status: 'stopped' });
    chat.tell({ ...serve, status: 'failed', rawOutput: { output: 'Command exited with code 2.\n\nCommand output:\nno port', exit_code: 2 } });
    expect(chat.cards()[0]).toMatchObject({ response: 'no port', ccBackground: { status: 'failed', exitCode: 2 } });
  });

  it('any command agy still reports as running at the end of a turn goes on in the background', () => {
    const chat = new Chat();
    chat.translator.beginPrompt();
    chat.tell({ kind: 'execute', name: 'run_command', rawInput: { CommandLine: 'sleep 600' } });
    chat.apply(chat.translator.endPrompt({ stopReason: 'end_turn' }).events);
    expect(chat.cards()[0].ccBackground).toMatchObject({ status: 'running' });
  });

  it('agy ending takes its background commands with it', () => {
    const chat = new Chat();
    chat.translator.beginPrompt();
    chat.apply(chat.translator.update({ sessionId: 's', update: { sessionUpdate: 'tool_call', ...call({ kind: 'execute', rawInput: { CommandLine: 'serve', IsDaemon: true } }) } as never }).events);
    chat.apply(chat.translator.endPrompt({ stopReason: 'end_turn' }).events);
    chat.apply(chat.translator.stopBackground());
    expect(chat.cards()[0]).toMatchObject({ response: 'Antigravity closed while this command was running.', ccBackground: { status: 'stopped' } });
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
    chat.state = chatReducer(chat.state, { type: 'PERMISSION_RESPONDED', sessionId: S, requestId: chat.askIds.get(1)! } as never);
    expect(chat.question('2', undefined, form)).toBe('c');
    expect(chat.cards()).toHaveLength(1);
  });

  it('keeps its buttons when an approval for the same call leaves the tool\'s name out', async () => {
    const chat = new Chat();
    announce(chat, { name: 'ask_question', rawInput });
    expect(chat.question('1', 'c', form)).toBe('c');
    await chat.ask(2, { sessionId: 's', toolCall: call({ title: 'Run ask_question' }), options: [] });
    expect(chat.cards().find((c) => c.toolUseId === 'c')).toMatchObject({ toolName: 'AskUserQuestion', status: 'awaiting-approval', requestId: expect.stringMatching(/^agy-/) });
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

describe('a tool with a plain name asked about without arguments', () => {
  it.each([['swarm', 'Run a group of specialists', 'Delete old branches with 4 helpers'], ['run_workflow', 'Run a workflow', 'Publish the site']])('%s keeps what Antigravity says about it', async (name, heading, title) => {
    const card = await new Chat().ask(1, { sessionId: 's', toolCall: call({ name, kind: 'other', title, rawInput: {} }), options: [] });
    expect(card).toMatchObject({ toolName: heading, input: { title } });
    expect(draw(card)).toContain(title);
  });
});

describe('a finished edit', () => {
  const edit = (oldText: string | undefined, newText: string, name = 'edit_file') => {
    const chat = new Chat();
    const rawInput = name === 'edit_file' ? { Path: '/w/a.txt', Target: 'x', Replacement: 'y' } : { Path: '/w/a.txt', Content: newText };
    chat.tell({ name, kind: 'edit', status: 'completed', rawInput, content: [{ type: 'diff', path: '/w/a.txt', ...(oldText === undefined ? {} : { oldText }), newText }] as never });
    const { linesAdded, linesRemoved } = chat.state.get(S)!.totals;
    return { card: chat.cards()[0], patch: chat.cards()[0].structuredPatch!, counted: [linesAdded, linesRemoved] };
  };
  const numbered = (n: number, word = 'line') => Array.from({ length: n }, (_, i) => `${word} ${i + 1}`);

  it('shows the changed lines with a few around them, at their real place in the file, and counts only those', () => {
    const before = numbered(100);
    const after = before.map((l, i) => (i === 49 ? 'changed' : l));
    const { patch, counted } = edit(`${before.join('\n')}\n`, `${after.join('\n')}\n`);
    expect(patch).toHaveLength(1);
    expect(patch[0]).toMatchObject({ oldStart: 46, newStart: 46 });
    expect(patch[0].lines).toEqual([' line 46', ' line 47', ' line 48', ' line 49', '-line 50', '+changed', ' line 51', ' line 52', ' line 53', ' line 54']);
    expect(counted).toEqual([1, 1]);
  });

  it('the count goes on beside the turn\'s tokens and across a Clear, and a reopened chat counts the same once', () => {
    const chat = new Chat();
    const edit = (toolCallId: string, oldText: string, newText: string) => chat.tell({ toolCallId, name: 'edit_file', kind: 'edit', status: 'completed', rawInput: { Path: '/w/a.ts', Target: 'x', Replacement: 'y' }, content: [{ type: 'diff', path: '/w/a.ts', oldText, newText }] as never });
    const body = Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n');
    const turn = (id: string, before: string, after: string) => {
      chat.translator.beginPrompt();
      edit(id, before, after);
      chat.apply(chat.translator.endPrompt({ stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 7 } } as AcpPromptResult).events);
    };
    turn('one', body, body.replace('line 7', 'line seven'));
    chat.apply(chat.translator.cleared().events);
    turn('two', body, body.replace('line 9\n', ''));
    const counted = (state: typeof chat.state) => { const t = state.get(S)!.totals; return [t.linesAdded, t.linesRemoved, t.inputTokens, t.outputTokens]; };
    expect(counted(chat.state)).toEqual([1, 2, 100, 14]);
    const page = { type: 'HISTORY_PAGE_LOADED', sessionId: S, events: JSON.parse(JSON.stringify(chat.events)), cursor: null, hasMore: false } as const;
    const reopened = chatReducer(chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: S }), page);
    expect(counted(reopened)).toEqual([1, 2, 100, 14]);
    expect(counted(chatReducer(reopened, page))).toEqual([1, 2, 100, 14]);
  });

  it('the recorded edits count what really changed', async () => {
    const totals = (await played('many-tools')).state.get(S)!.totals;
    expect([totals.linesAdded, totals.linesRemoved]).toEqual([3, 2]); // two lines of README.md, and notes.txt with one
  });

  it('a file without a last line break, or with Windows line ends, does not read as changed there', () => {
    expect(edit('a\r\nb\r\n', 'a\nc').patch[0].lines).toEqual([' a', '-b', '+c']);
  });

  it('a new file is all added', () => {
    expect(edit(undefined, 'a\nb\n', 'write_file')).toMatchObject({ patch: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2, lines: ['+a', '+b'] }], counted: [2, 0] });
  });

  /** `count` lines replaced, each `apart` from the next. */
  const replaced = (lines: string[], count: number, apart: number) => lines.map((l, i) => (i % apart === 0 && i / apart < count ? `new ${i}` : l));
  it.each([[2_000, 499, 3], [2_000, 501, 3], [5_000, 600, 8]])('%i lines with %i replaced: counts exactly those', (size, count, apart) => {
    const before = numbered(size);
    expect(edit(before.join('\n'), replaced(before, count, apart).join('\n')).counted).toEqual([count, count]);
  });

  it('one line in a million is compared without a word about its size', () => {
    const before = numbered(1_000_000);
    const { patch, counted } = edit(before.join('\n'), before.map((l, i) => (i === 500_000 ? 'new' : l)).join('\n'));
    expect(patch).toMatchObject([{ oldStart: 499_997, newStart: 499_997 }]);
    expect(counted).toEqual([1, 1]);
  });

  it.each<[string, () => [string[], string[]]]>([
    ['every line of a long file', () => [numbered(60_000), numbered(60_000, 'row')]],
    ['thousands of lines across a file', () => [numbered(20_000), replaced(numbered(20_000), 2_000, 10)]],
    ['both ends of a huge file', () => [numbered(1_000_000), ['a', ...numbered(1_000_000).slice(1, -1), 'b']]],
    ['long runs of blank lines', () => [['a', ...Array(1_500_000).fill(''), 'b'], ['c', ...Array(1_400_000).fill(''), 'd']]],
  ])('too large to compare (%s): no number at all, and the card says so over the call\'s own text', (_what, files) => {
    const [before, after] = files().map((lines) => lines.join('\n'));
    const { patch, counted, card } = edit(before, after);
    expect(patch).toEqual([{ oldStart: 0, oldLines: 0, newStart: 0, newLines: 0, lines: [], tooLarge: true }]);
    expect(counted).toEqual([0, 0]);
    const text = openedText(card);
    expect(text).toContain('Large change — added and removed lines are not counted.');
    expect(text).toMatch(/−x.*\+y/);
  });

  it('the same for a file written whole', () => {
    const { counted, card } = edit(numbered(60_000).join('\n'), numbered(60_000, 'row').join('\n'), 'write_file');
    expect(counted).toEqual([0, 0]);
    const text = openedText(card);
    expect(text).toContain('Large change — added and removed lines are not counted.');
    expect(text).toContain('row 1');
  });

  it('only whole lines at both ends count as the same', () => {
    expect(edit('one\nxy\nlast\n', 'onf\nzy\nlast\n').patch[0].lines).toEqual(['-one', '-xy', '+onf', '+zy', ' last']);
    expect(edit('a\na\n', 'a\na\na\n').counted).toEqual([1, 0]);
    expect(edit('a\nb\n', '').patch).toMatchObject([{ oldStart: 1, oldLines: 2, newStart: 0, newLines: 0, lines: ['-a', '-b'] }]);
  });
});

describe('one edit call with several changes in a file', () => {
  const Edits = [{ Target: 'first old', Replacement: 'first new' }, { Target: 'second old', Replacement: '' }];
  const ask = (rawInput: Record<string, unknown>) => new Chat().ask(1, { sessionId: 's', toolCall: call({ name: 'edit_file', kind: 'edit', rawInput }), options: [] });

  it('asks as an edit of the named file, with every change on the card', async () => {
    const card = await ask({ Path: '/w/a.ts', Edits });
    expect(card).toMatchObject({ toolName: 'Edit', input: { file_path: '/w/a.ts', edits: [{ old_string: 'first old', new_string: 'first new' }, { old_string: 'second old', new_string: '' }] } });
    const text = draw(card);
    for (const part of ['Change a.ts?', 'first old', 'first new', 'second old']) expect(text).toContain(part);
    expect(text).not.toMatch(/Target|Replacement|Also sent|No change content/);
  });

  it('lists what the card has no place for, also inside one change', async () => {
    expect(draw(await ask({ Path: '/w/a.ts', Edits, Force: true }))).toContain('Forcetrue');
    cleanup();
    const text = draw(await ask({ Path: '/w/a.ts', Edits: [{ ...Edits[0], AllowMultiple: true }] }));
    for (const part of ['first new', '"AllowMultiple": true']) expect(text).toContain(part);
  });

  it.each([
    ['a change that names a file', [Edits[0], { Target: 'x', Replacement: 'y', Path: '/q/b.ts' }]], ['one that names it in another way', [{ Target: 'x', Replacement: 'y', OtherFile: 'b.ts' }]],
    ['no changes', []], ['a change without its new text', [Edits[0], { Target: 'x' }]], ['a change that is not one', ['rm x']], ['no list', 'rm x'],
  ])('%s: the raw arguments', async (_what, odd) => {
    expect(await ask({ Path: '/w/a.ts', Edits: odd })).toMatchObject({ toolName: 'edit_file', input: { Path: '/w/a.ts', Edits: odd } });
  });

  it('as recorded: closed it names the file, opened it shows each change at its place', async () => {
    const card = (await played('many-tools')).named('Edit').find((c) => 'edits' in c.input)!;
    const { container } = render(<ChatProvider><ToolCard tool={card} sessionId={S} /></ChatProvider>);
    expect(container.textContent).toContain('README.md');
    expect(container.textContent).not.toMatch(/Edits|Sums Project/);
    fireEvent.click(container.querySelector('button')!);
    for (const part of ['# Sums Project', 'A tiny project.', 'A small project.']) expect(container.textContent).toContain(part);
  });

  it('failed, it still shows what it tried to change', () => {
    const chat = new Chat();
    chat.tell({ name: 'edit_file', kind: 'edit', status: 'failed', rawInput: { Path: '/w/a.ts', Edits }, content: [{ type: 'content', content: { type: 'text', text: 'not found' } }] as never });
    const { container } = render(<ChatProvider><ToolCard tool={chat.cards()[0]} sessionId={S} /></ChatProvider>);
    if (!screen.queryByTestId('tool-card-body')) fireEvent.click(container.querySelector('button')!);
    for (const part of ['first old', 'second old', 'not found']) expect(container.textContent).toContain(part);
  });
});

describe('a sub-agent once it is over', () => {
  type Bg = Partial<NonNullable<ToolCallState['ccBackground']>>;
  const card = (ccBackground: Bg, id = 'c') => ({ toolUseId: id, toolName: 'Agent', input: { description: 'Line counter', prompt: 'p', subagent_type: 'research' }, status: 'complete', response: '', ccBackground: { taskId: id, status: 'ended', ...ccBackground } }) as unknown as ToolCallState;
  const NOT_RUN: Bg = { status: 'stopped', ending: 'not-run', summary: 'Not run: you said No.' };
  const PARTLY: Bg = { ending: 'partly-run', summary: 'You said No to one of its steps.' };
  const NO_REPORT: Bg = { ending: 'no-report', summary: 'Ended without a report.' };
  const UNHEARD: Bg = { ending: 'unheard', summary: 'Its steps and results are not shown here.' };

  it.each<[Bg, string, boolean]>([
    [NOT_RUN, 'Not run', true],
    [PARTLY, 'Partly run', false],
    [NO_REPORT, 'No report', false],
    [{ ending: 'no-report', summary: 'Did not say whether it finished.', result: '2 lines' }, 'End unknown', false],
    [UNHEARD, '', false],
    [{ status: 'stopped' }, 'Stopped', true],
  ])('its card says what is known: %j', (bg, tag, stopped) => {
    const { container } = render(<ChatProvider><ToolCard tool={card(bg)} sessionId={S} /></ChatProvider>);
    const icon = container.querySelector('button')!.firstElementChild!;
    expect(icon.getAttribute('data-icon')).toBe(stopped ? null : 'ended'); // never a tick, a cross or the stopped mark
    expect(container.textContent!.replace(/Agent: Line counter|· research/g, '')).toBe(tag);
    fireEvent.click(container.querySelector('button')!);
    if (bg.summary) expect(screen.getAllByText(bg.summary)).toHaveLength(1);
    expect(container.textContent!.includes('Report')).toBe('result' in bg); // why it ended is not its report
  });

  it.each<[string, Bg[], string]>([
    ['never heard of', [UNHEARD, UNHEARD], 'Ran 2 specialists'],
    ['no report, and partly run', [NO_REPORT, PARTLY], 'Ran 2 specialists'],
    ['one refused', [UNHEARD, NOT_RUN], 'Ran 2 specialists — 1 stopped'],
  ])('the closed group (%s)', (_name, all, headline) => {
    const { container } = render(<ChatProvider><CollapsedToolGroup tools={all.map((bg, i) => card(bg, `c${i}`))} sessionId={S} /></ChatProvider>);
    expect(container.querySelector('button')!.textContent).toBe(`|${headline}`);
    expect(!!container.querySelector('[data-icon="ended"]')).toBe(!all.includes(NOT_RUN));
  });

  it.each<[Bg, string, string]>([[UNHEARD, 'ended', 'ended'], [NO_REPORT, 'ended', 'ended'], [PARTLY, 'ended', 'ended'], [NOT_RUN, 'stopped', 'interrupted']])('the list of sub-agents counts %j as %s', (bg, outcome, status) => {
    const tool = card(bg);
    const { run } = ccRunFromCard('c', tool)!;
    expect(run.status).toBe(status);
    expect(helperOutcome(run, tool)).toBe(outcome);
  });
});

describe('words that mean nothing to a person', () => {
  it('"self", agy\'s word for a sub-agent of no particular kind, is nowhere, and no other kind is made up for it', async () => {
    for (const agent of (await played('sub-deny')).named('Agent')) {
      const { container } = render(<ChatProvider><ToolCard tool={agent} sessionId={S} /></ChatProvider>);
      fireEvent.click(container.querySelector('button')!);
      expect(container.textContent).toContain(agent.input.description as string);
      expect(container.textContent).not.toMatch(/\bself\b|general-purpose/);
      const row = ccRunFromCard(agent.toolUseId, agent)!;
      expect(row).toMatchObject({ run: { title: agent.input.description }, agentTypeLabel: undefined });
      expect(JSON.stringify(row)).not.toMatch(/"self"|general-purpose/);
      cleanup();
    }
  });

  it('a named kind still shows', () => {
    const chat = new Chat();
    chat.tell({ name: 'invoke_subagent', kind: 'other', status: 'completed', rawInput: { Prompt: 'p', Role: 'R', TypeName: 'research' } });
    expect(draw(chat.cards()[0])).toContain('research');
    expect(ccRunFromCard('c', chat.cards()[0])).toMatchObject({ agentTypeLabel: 'research' });
  });

  it('a Pages tool reads word for word as it does in a Claude Code chat', () => {
    const agy = toolShape(call({ name: 'call_mcp_tool', kind: 'execute', rawInput: { ServerName: 'youcoded-pages', ToolName: 'UpdatePageData', Arguments: { page: 'budget' } } }));
    const claude = { toolUseId: 'x', toolName: 'mcp__youcoded-pages__UpdatePageData', input: { page: 'budget' }, status: 'complete', response: '' } as ToolCallState;
    const ours = draw({ ...claude, toolName: agy.toolName, input: agy.toolInput });
    cleanup();
    expect(ours).toBe(draw(claude));
  });
});

describe('helpers, check-backs and background tasks', () => {
  it('as recorded: each reads as a plain line', async () => {
    const chat = await played('many-tools');
    const line = (name: string) => { const text = draw(chat.named(name)[0]); cleanup(); return text; };
    expect(line('Check on specialists')).toBe('Check on specialists');
    expect(line('ScheduleWakeup')).toContain('Checking back in 30 s· Check on image-generator subagent');
    expect(line('TaskOutput')).toContain('Checked on a background task');
    expect(chat.cards().map((c) => c.toolName)).not.toEqual(expect.arrayContaining([expect.stringMatching(/^(manage_|schedule)/)]));
  });

  it('one with nothing inside has no arrow and does not open; with a result it does', async () => {
    const card = (await played('many-tools')).named('Check on specialists')[0];
    const closed = render(<ChatProvider><ToolCard tool={{ ...card, response: '' }} sessionId={S} /></ChatProvider>).container;
    expect(closed.querySelector('button')).toBeNull();
    expect(screen.queryByTestId('tool-card-chevron')).toBeNull();
    cleanup();
    expect(openedText({ ...card, response: 'two at work' })).toContain('two at work');
  });

  // No known call reaches these with empty arguments; each has something to show, so it must open if one ever does.
  it.each<[string, Partial<ToolCallState>]>([
    ['a helper\'s report without a run record', { toolName: 'Task', specialistReport: { status: 'completed', text: 'the report' } as any }],
    ['a command with a run record', { toolName: 'Bash', shellRun: { shellId: 's1', status: 'completed', exitCode: 0 } as any }],
    ['a failed launch with a background record', { toolName: 'Agent', status: 'failed', ccBackground: { taskId: 't', status: 'stopped', summary: 'never ran' } }],
  ])('%s opens although it was given nothing', (_name, over) => {
    draw({ toolUseId: 'x', toolName: 'Bash', input: {}, status: 'complete', ...over } as ToolCallState);
    expect(screen.queryByTestId('tool-card-chevron')).not.toBeNull();
  });

  it('a check-back lists its condition too', async () => {
    const card = await new Chat().ask(1, { sessionId: 's', toolCall: call({ name: 'schedule', kind: 'other', rawInput: { DurationSeconds: 30, Prompt: 'look', TimerCondition: 'abc' } }), options: [] });
    expect(draw(card)).toContain('Timer conditionabc');
  });

  // Not recorded: other shapes of these, and any call of `swarm` and `run_workflow`.
  it.each([
    ['manage_subagents', { Action: 'kill', Id: 'x' }, 'Manage specialists'],
    ['manage_subagents', { Action: 'list', All: true }, 'Manage specialists'],
    ['schedule', { CronExpression: '0 9 * * *', Prompt: 'look' }, 'Schedule a check-back'],
    ['schedule', { DurationSeconds: 30, Prompt: 'look', Repeat: 5 }, 'Schedule a check-back'],
    ['manage_task', { Action: 'status', TaskId: 't', Tail: 5 }, 'Manage a background task'],
    ['swarm', { Goal: 'x', Members: 3 }, 'Run a group of specialists'],
    ['run_workflow', { Script: 'x' }, 'Run a workflow'],
  ])('%s %j: a plain heading and everything it was given', async (name, rawInput, heading) => {
    const card = await new Chat().ask(1, { sessionId: 's', toolCall: call({ name, kind: 'other', rawInput }), options: [] });
    expect(card.input).toMatchObject(rawInput);
    const text = draw(card);
    expect(text).toContain(heading);
    for (const [key, value] of Object.entries(rawInput)) {
      const label = key.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
      expect(text.toLowerCase()).toContain(`${label}${String(value).toLowerCase()}`);
    }
  });
});
