// Pins the pure finder behind the bottom-of-chat cards, the floater strip and
// the red session dot (their wiring is not rendered here). Before 2026-09-16 those only
// looked at the main assistant's own tools in the active turn, so a helper's
// request — often in a background hire's card several turns up — told the user
// nothing (the "still pending on their screen" phantom approval).
import { describe, it, expect } from 'vitest';
import { helperAsksOf, hasHelperAsk } from '../src/renderer/utils/specialist-cards';
import { eventToAction } from '../src/renderer/state/transcript-event-actions';
import { hookEventToAction } from '../src/renderer/state/hook-dispatcher';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import type { ChatState } from '../src/renderer/state/chat-types';
import type { HookEvent, ToolCallState, TranscriptEvent } from '../src/shared/types';

const task = (id: string, segs: ToolCallState['subagentSegments'], title = 'Wren the Whistling Worker'): ToolCallState => ({
  toolUseId: id,
  toolName: 'Task',
  input: {},
  status: 'complete',
  subagentSegments: segs,
  specialistRun: { childId: `child-${id}`, parentToolCallId: id, agentType: 'worker', title } as any,
});

const seg = (toolUseId: string, status: 'running' | 'awaiting-approval', requestId?: string) => ({
  type: 'tool' as const, id: `sa-tool-${toolUseId}`, toolUseId, toolName: 'Bash',
  input: { command: 'rm -rf dist' }, status, requestId, denyListed: true,
});

describe('helperAsksOf', () => {
  it('lifts a waiting helper request from a finished Task card, named after the helper', () => {
    const calls = new Map([['t1', task('t1', [seg('c1', 'running'), seg('c2', 'awaiting-approval', 'req-1')])]]);
    const asks = helperAsksOf(calls);
    expect(asks).toHaveLength(1);
    expect(asks[0]).toMatchObject({
      toolUseId: 'c2', toolName: 'Bash', status: 'awaiting-approval', requestId: 'req-1', denyListed: true,
      specialist: { childId: 'child-t1', agentType: 'worker', title: 'Wren the Whistling Worker' },
    });
    expect(hasHelperAsk(calls)).toBe(true);
  });

  it('ignores answered rows, rows with no request, and non-Task cards', () => {
    const plain: ToolCallState = { toolUseId: 'b1', toolName: 'Bash', input: {}, status: 'awaiting-approval', requestId: 'main-1' };
    const calls = new Map<string, ToolCallState>([
      ['t1', task('t1', [seg('c1', 'running', undefined), seg('c3', 'awaiting-approval', undefined)])],
      ['b1', plain],
    ]);
    expect(helperAsksOf(calls)).toEqual([]);
    expect(hasHelperAsk(calls)).toBe(false);
  });

  it('collects requests across several helpers', () => {
    const calls = new Map([
      ['t1', task('t1', [seg('c1', 'awaiting-approval', 'r1')])],
      ['t2', task('t2', [seg('c2', 'awaiting-approval', 'r2')], 'Nadia the Rambling Researcher')],
    ]);
    expect(helperAsksOf(calls).map((a) => [a.requestId, a.specialist?.title])).toEqual([
      ['r1', 'Wren the Whistling Worker'],
      ['r2', 'Nadia the Rambling Researcher'],
    ]);
  });

  it('skips a request that already has its own top-level card, so it never shows twice', () => {
    const topLevel: ToolCallState = { toolUseId: 'perm-r1', toolName: 'Bash', input: {}, status: 'awaiting-approval', requestId: 'r1' };
    const calls = new Map<string, ToolCallState>([
      ['perm-r1', topLevel],
      ['t1', task('t1', [seg('c1', 'awaiting-approval', 'r1'), seg('c2', 'awaiting-approval', 'r2')])],
    ]);
    expect(helperAsksOf(calls).map((a) => a.requestId)).toEqual(['r2']);
  });
});

// Before 2026-12-16 only `Task` cards (our own engine's) were looked at, so a Claude Code helper's request reached its `Agent` card and
// nothing else: no card at the bottom, no red dot. The payload below is the one captured live (docs/cc-dependencies.md, 2026-11-18, CLI 2.1.327).
describe('a Claude Code helper\'s request', () => {
  const S = 's1';
  const event = (type: string, data: Record<string, unknown>) => ({ type, sessionId: S, uuid: `${type}-${JSON.stringify(data).length}`, timestamp: 1, data }) as unknown as TranscriptEvent;
  const request: HookEvent = { type: 'PermissionRequest', sessionId: S, timestamp: 2, payload: {
    _requestId: 'r1', tool_name: 'Bash', tool_input: { command: 'touch x' }, agent_id: 'adb5558250c1b37c5', agent_type: 'general-purpose', permission_mode: 'default',
  } };
  const helper = [
    event('tool-use', { toolUseId: 'a1', toolName: 'Agent', toolInput: { description: 'Make a file', subagent_type: 'general-purpose' } }),
    event('tool-result', { toolUseId: 'a1', toolResult: 'launched', isError: false, backgroundTaskId: 'adb5558250c1b37c5' }),
  ];
  function run(...entries: Array<TranscriptEvent | HookEvent>) {
    let state: ChatState = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: S });
    for (const e of entries) {
      const actions = 'payload' in e ? [hookEventToAction(e)!] : eventToAction(e, { live: true });
      for (const a of actions) state = chatReducer(state, a);
    }
    return state.get(S)!.toolCalls;
  }

  it('shows at the bottom of the chat and counts for the red dot, named as Claude Code names the helper', () => {
    const calls = run(...helper, request);
    expect(calls.size).toBe(1); // it is on the helper's card, so there is no other card for it
    expect(helperAsksOf(calls)).toMatchObject([{ toolName: 'Bash', input: { command: 'touch x' }, requestId: 'r1', specialist: { childId: 'adb5558250c1b37c5', title: 'general-purpose' } }]);
    expect(hasHelperAsk(calls)).toBe(true);
  });

  it('is gone from both once it is answered', () => {
    const calls = run(...helper, request, { type: 'PermissionResolved', sessionId: S, timestamp: 3, payload: { _requestId: 'r1' } });
    expect(helperAsksOf(calls)).toEqual([]);
    expect(hasHelperAsk(calls)).toBe(false);
  });

  it('still shows when the helper had already been marked finished', () => {
    const calls = run(...helper, event('background-task', { toolUseId: 'a1', backgroundTask: { taskIds: ['adb5558250c1b37c5'], status: 'completed' } }), request);
    expect(hasHelperAsk(calls)).toBe(true);
  });
});
