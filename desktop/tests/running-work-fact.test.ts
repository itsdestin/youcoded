// The computer's running list applied to a chat's cards and command list (state/running-work-fact.ts).
import { describe, it, expect } from 'vitest';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { backgroundCommandList } from '../src/renderer/state/background-commands';
import { serializeChatState, deserializeChatState, type ChatAction, type ChatState } from '../src/renderer/state/chat-types';
import { SessionRecords } from '../src/main/session-record';
import type { RunningWorkItem } from '../src/shared/running-work';

const S = 's';
const run = (...actions: ChatAction[]): ChatState => actions.reduce(chatReducer, chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: S } as ChatAction));
const launch = (id: string, tool = 'Agent'): ChatAction[] => [
  { type: 'TRANSCRIPT_TOOL_USE', timestamp: 1, sessionId: S, uuid: `u${id}`, toolUseId: id, toolName: tool, toolInput: { description: id, command: 'x' } } as ChatAction,
  { type: 'TRANSCRIPT_TOOL_RESULT', timestamp: 2, sessionId: S, uuid: `r${id}`, toolUseId: id, result: 'ok', isError: false, backgroundTaskId: `t${id}` } as ChatAction,
];
const notice = (id: string, extra: object = {}): ChatAction => ({ type: 'TRANSCRIPT_BACKGROUND_TASK', sessionId: S, uuid: `n${id}`, taskIds: [`t${id}`], status: 'completed', ...extra } as ChatAction);
const work = (items: RunningWorkItem[], settled = false): ChatAction => ({ type: 'RUNNING_WORK_CHANGED', sessionId: S, work: { items, settled } });
const agent = (id: string, extra: object = {}): RunningWorkItem => ({ id: `t${id}`, kind: 'agent', ...extra });
const bg = (s: ChatState, id: string) => s.get(S)!.toolCalls.get(id)!.ccBackground;

describe('helpers', () => {
  it('a "completed" notice for a helper that is only waiting leaves it waiting', () => {
    const s = run(...launch('A'), work([agent('A', { waiting: true })]), notice('A'));
    expect(bg(s, 'A')).toEqual({ taskId: 'tA', status: 'running', waiting: true });
  });
  it('a finished helper the list names is working again', () => {
    expect(bg(run(...launch('A'), notice('A'), work([agent('A')])), 'A')?.status).toBe('running');
  });
  it('one whose end was never reported ends only once the list is settled', () => {
    expect(bg(run(...launch('A'), work([])), 'A')?.status).toBe('running');
    expect(bg(run(...launch('A'), work([], true)), 'A')?.status).toBe('completed');
  });
  it('a failure reported before the list let go of the helper is still a failure', () => {
    const told = run(...launch('A'), work([agent('A')]), notice('A', { status: 'failed' }));
    expect(bg(told, 'A')?.status).toBe('failed'); // at once, not "working" until the list lets go
    expect(bg([work([]), work([], true)].reduce(chatReducer, told), 'A')?.status).toBe('failed');
  });
  it('an earlier run’s failure is not read as the end of a later run', () => {
    const s = run(...launch('A'), notice('A', { status: 'failed' }), work([agent('A')]), work([], true));
    expect(bg(s, 'A')?.status).toBe('completed');
  });
  it('a late notice still says how it ended', () => {
    expect(bg(run(...launch('A'), work([], true), notice('A', { status: 'failed' })), 'A')?.status).toBe('failed');
  });
});

describe('commands', () => {
  it('lists one no loaded card launched, and the same array for the same reading', () => {
    const s = run(work([{ id: 'far', kind: 'command', label: 'Full test run', ownerAgentId: 'x' }]));
    const list = backgroundCommandList(s.get(S)!);
    expect(list).toMatchObject([{ label: 'Full test run', status: 'running', cardNotLoaded: true }]);
    const again = chatReducer(s, work([{ id: 'far', kind: 'command', label: 'Full test run', ownerAgentId: 'x' }], true));
    expect(backgroundCommandList(again.get(S)!)).toBe(list);
  });
  it('a list read before a command began does not end it', () => {
    const settled = (asOf: number): ChatAction => ({ type: 'RUNNING_WORK_CHANGED', sessionId: S, work: { items: [], settled: true, asOf } });
    const early = run(...launch('C', 'Bash'), settled(0));
    expect(backgroundCommandList(early.get(S)!)[0].status).toBe('running');
    expect(backgroundCommandList(chatReducer(early, settled(1_000)).get(S)!)[0].status).toBe('completed');
  });
  it('lists a loaded one once, and ends one whose end was never reported', () => {
    const listed = run(...launch('C', 'Bash'), work([{ id: 'tC', kind: 'command' }], true));
    expect(backgroundCommandList(listed.get(S)!)).toHaveLength(1);
    expect(backgroundCommandList(chatReducer(listed, work([], true)).get(S)!)[0].status).toBe('completed');
  });
});

describe('a workflow whose card is not loaded', () => {
  const progress = { type: 'WORKFLOW_PROGRESS', sessionId: S, toolUseId: 'w', progress: { runId: 'r', helpers: [] } } as ChatAction;
  const over = (s: ChatState) => s.get(S)!.workflowRuns!.w.over;
  it('ends when Claude Code exits, or when its settled list has no workflow', () => {
    expect(over(run(progress, { type: 'SESSION_PROCESS_EXITED', sessionId: S, exitCode: 0 } as ChatAction))).toBe(true);
    expect(over(run(progress, work([], true)))).toBe(true);
  });
  it('ends while a different workflow runs', () => {
    expect(over(run(progress, work([{ id: 'x', kind: 'workflow', toolUseId: 'other' }], true)))).toBe(true);
  });
  it('keeps running while the list has it, or before the list is settled', () => {
    expect(over(run(progress, work([{ id: 'x', kind: 'workflow', toolUseId: 'w' }], true)))).toBeUndefined();
    expect(over(run(progress, work([{ id: 'x', kind: 'workflow' }], true)))).toBeUndefined(); // cannot tell which one it is
    expect(over(run(progress, work([])))).toBeUndefined();
  });
});

describe('where the list goes', () => {
  it('changes nothing when the same reading arrives again', () => {
    const s = run(...launch('A'), work([agent('A')], true));
    expect(chatReducer(s, work([agent('A')], true))).toBe(s);
  });
  it('is dropped when Claude Code exits, so nothing stays "working"', () => {
    const s = run(...launch('A'), work([agent('A'), agent('far')]), { type: 'SESSION_PROCESS_EXITED', sessionId: S, exitCode: 0 } as ChatAction);
    expect(s.get(S)!.runningWork).toBeUndefined();
    expect(bg(s, 'A')?.status).toBe('stopped');
  });
  it('survives being handed to another screen, and reaches a screen that opens later', () => {
    const s = run(work([agent('far')]));
    expect(deserializeChatState(serializeChatState(s)).get(S)!.runningWork).toEqual(s.get(S)!.runningWork);
    const r = new SessionRecords(); r.begin(S);
    r.note(S, 'session:live', { sessionId: S, kind: 'running-work', work: { items: [agent('far')], settled: false } });
    expect(r.liveFill(S).map((p: any) => p.payload.work).filter(Boolean)).toEqual([{ items: [agent('far')], settled: false }]);
  });
});
