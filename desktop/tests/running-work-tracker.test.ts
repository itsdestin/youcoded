// What a Claude Code conversation has running in the background (main/running-work-tracker.ts), driven by a recording of a
// real session's hooks: a helper launched, waiting on its own command, resumed, and a command stopped.
import { describe, it, expect } from 'vitest';
import { RunningWorkTracker } from '../src/main/running-work-tracker';
import type { RunningWork } from '../src/shared/running-work';
import recording from './fixtures/running-work-hooks.json';

const S = 's';
function rig() {
  let now = 1_000_000;
  let timer: { fn: () => void; at: number } | null = null;
  const sent: RunningWork[] = [];
  const t = new RunningWorkTracker({
    publish: (_s, w) => { sent.push(w); },
    isClaude: () => true,
    now: () => now,
    setTimer: (fn, ms) => (timer = { fn, at: now + ms }),
    clearTimer: () => { timer = null; },
  });
  const advance = (ms: number) => { now += ms; if (timer && timer.at <= now) { const f = timer.fn; timer = null; f(); } };
  return { t, sent, advance, last: () => sent[sent.length - 1], hook: (p: Record<string, unknown>) => t.noteHook(S, p) };
}
const shape = (w?: RunningWork) => (w?.items ?? []).map((i) => `${i.kind}${i.waiting ? ':waiting' : ''}`);
const launch = (id: string, by?: string) => ({ hook_event_name: 'PostToolUse', tool_name: 'Agent', ...(by ? { agent_id: by } : {}), tool_input: { description: id }, tool_response: { status: 'async_launched', agentId: id } });
const bash = (id: string, by?: string) => ({ hook_event_name: 'PostToolUse', tool_name: 'Bash', ...(by ? { agent_id: by } : {}), tool_input: { command: 'x' }, tool_response: { backgroundTaskId: id } });
const stop = (ids: Array<[string, string]>, agent?: string) => ({ hook_event_name: agent ? 'SubagentStop' : 'Stop', ...(agent ? { agent_id: agent } : {}), background_tasks: ids.map(([type, id]) => ({ type, id, status: 'running', description: id })) });

describe('the recorded session', () => {
  it('follows the helper from working, to waiting on its command, to working again, to over', () => {
    const r = rig();
    const seen: string[] = [];
    let at = 0;
    for (const e of recording.events) {
      r.advance(e.at - at); at = e.at;
      r.hook(e as Record<string, unknown>);
      const s = shape(r.last()).join(' ');
      if (seen[seen.length - 1] !== s) seen.push(s);
    }
    expect(seen).toEqual([
      '', 'agent', 'agent command', // launched, then it starts its own command
      'command agent:waiting', // its turn ended; the command still runs
      'command agent', 'agent command', // SendMessage resumed it; then Claude Code's own order
      '', // both over
      'command', '', // the conversation's own command, stopped with TaskStop
      'agent',
    ]);
  });
});

describe('RunningWorkTracker', () => {
  it('says who started a command', () => {
    const r = rig();
    r.hook(launch('A')); r.hook(bash('c1', 'A')); r.hook(bash('c2'));
    expect(r.last().items.map((i) => i.ownerAgentId)).toEqual([undefined, 'A', undefined]);
  });
  it('a helper is not waiting on a command the conversation itself started', () => {
    const r = rig();
    r.hook(launch('A')); r.hook(bash('c1'));
    r.hook(stop([['subagent', 'A'], ['shell', 'c1']], 'A'));
    expect(shape(r.last())).toEqual(['command']);
  });
  it('waits through a chain: a helper waiting on a helper that is waiting', () => {
    const r = rig();
    r.hook(launch('A')); r.hook(launch('B', 'A')); r.hook(bash('c', 'B')); r.advance(3_000);
    r.hook(stop([['shell', 'c']]));
    expect(shape(r.last()).sort()).toEqual(['agent:waiting', 'agent:waiting', 'command']);
  });
  it('a waiting helper is over once what it waited on is gone and it was not woken', () => {
    const r = rig();
    r.hook(launch('A')); r.hook(bash('c', 'A')); r.hook(stop([['subagent', 'A'], ['shell', 'c']], 'A')); r.advance(3_000);
    r.hook(stop([]));
    expect(r.last().items).toEqual([]);
  });
  it('a finished helper woken by another counts again', () => {
    const r = rig();
    r.hook(launch('A')); r.hook(stop([['subagent', 'A']], 'A'));
    expect(r.last().items).toEqual([]);
    r.hook({ hook_event_name: 'SubagentStart', agent_id: 'A' });
    expect(shape(r.last())).toEqual(['agent']);
  });
  it('never counts an agent that is not background work', () => {
    const r = rig();
    r.hook({ hook_event_name: 'SubagentStart', agent_id: 'internal', agent_type: '' });
    expect(r.sent).toEqual([]);
  });
  it('a list that crossed a fresh launch does not drop it', () => {
    const r = rig();
    r.hook(launch('A')); r.advance(100); r.hook(stop([]));
    expect(shape(r.last())).toEqual(['agent']);
  });
  it('is settled only a few seconds after a full list', () => {
    const r = rig();
    r.hook(launch('A')); r.hook(stop([['subagent', 'A']]));
    expect(r.last().settled).toBe(false);
    r.advance(5_000);
    expect(r.last()).toMatchObject({ settled: true, items: [{ id: 'A' }] });
  });
  it('a "completed" notice ends a command but never a helper (its notice can arrive after new work)', () => {
    const r = rig();
    r.hook(launch('A')); r.hook(bash('c'));
    r.t.noteEnded(S, ['A', 'c'], 'completed');
    expect(r.last().items.map((i) => i.id)).toEqual(['A']);
  });
  it('a new Claude Code process starts empty; /clear and /compact do not', () => {
    const r = rig();
    r.hook(launch('A'));
    r.hook({ hook_event_name: 'SessionStart', source: 'compact' });
    expect(shape(r.last())).toEqual(['agent']);
    r.hook({ hook_event_name: 'SessionStart', source: 'resume' });
    expect(r.last().items).toEqual([]);
  });
  it('an older Claude Code that sends no list is never settled', () => {
    const r = rig();
    r.hook(launch('A')); r.hook({ hook_event_name: 'SubagentStop', agent_id: 'A' }); r.advance(60_000);
    expect(r.last().items).toEqual([]);
    expect(r.sent.some((w) => w.settled)).toBe(false);
  });
  it('a tool hook landing just after the helper stopped does not bring it back; a later run does', () => {
    const r = rig();
    r.hook(launch('A')); r.hook(stop([['subagent', 'A']], 'A'));
    r.hook({ hook_event_name: 'PostToolUse', tool_name: 'Read', agent_id: 'A' });
    expect(r.last().items).toEqual([]);
    r.advance(6_000); r.hook({ hook_event_name: 'PreToolUse', tool_name: 'Read', agent_id: 'A' });
    expect(shape(r.last())).toEqual(['agent']);
  });
  it('a list with a kind it cannot read never ends anything; a documented kind no chip shows does not matter', () => {
    const r = rig();
    r.hook(bash('c')); r.advance(3_000);
    r.hook(stop([['renamed', 'c'], ['brand new', 'x']])); r.advance(10_000);
    expect(shape(r.last())).toEqual(['command']);
    expect(r.last().settled).toBe(false);
    r.hook(stop([['MCP task', 'm']])); r.advance(5_000);
    expect(r.last()).toMatchObject({ items: [], settled: true });
  });
  it('a helper that failed or was stopped is over at its notice, since it fires no stop hook', () => {
    for (const status of ['failed', 'stopped']) {
      const r = rig();
      r.hook(launch('A')); r.t.noteEnded(S, ['A'], status);
      expect(r.last().items).toEqual([]);
      r.hook({ hook_event_name: 'PreToolUse', tool_name: 'Read', agent_id: 'A' });
      expect(r.last().items).toEqual([]);
    }
  });
  it('tracks nothing for an older Claude Code once it is known to send no list, until the next process', () => {
    const r = rig();
    r.hook(launch('A')); r.hook({ hook_event_name: 'Stop' }); r.hook(launch('B'));
    expect(r.last().items).toEqual([]);
    r.hook({ hook_event_name: 'SessionStart', source: 'resume' }); r.hook(launch('C'));
    expect(shape(r.last())).toEqual(['agent']);
  });
  it('a listed task that says it is over is not counted', () => {
    const r = rig();
    r.hook({ hook_event_name: 'Stop', background_tasks: [{ type: 'shell', id: 'c', status: 'completed' }, { type: 'shell', id: 'd', status: 'running' }] });
    expect(r.last().items.map((i) => i.id)).toEqual(['d']);
  });
  it('keeps the launching call of a workflow through a full list, and says when that list was read', () => {
    const r = rig();
    r.hook({ hook_event_name: 'PostToolUse', tool_name: 'Workflow', tool_use_id: 'tu', tool_input: {}, tool_response: { status: 'async_launched', taskId: 'w' } });
    r.hook(stop([['workflow', 'w']])); r.advance(5_000);
    expect(r.last()).toMatchObject({ settled: true, asOf: 1_000_000, items: [{ kind: 'workflow', toolUseId: 'tu' }] });
  });
  it('a stop without a list cancels the pending "all over", and a later list starts tracking again', () => {
    const r = rig();
    r.hook(launch('A')); r.hook(stop([['subagent', 'A']])); r.hook({ hook_event_name: 'Stop' }); r.advance(60_000);
    expect(r.sent.some((w) => w.settled)).toBe(false);
    r.hook(stop([['subagent', 'A']]));
    expect(shape(r.last())).toEqual(['agent']);
  });
  it('a helper ended with TaskStop is not brought back by its last tool hook', () => {
    const r = rig();
    r.hook(launch('A'));
    r.hook({ hook_event_name: 'PostToolUse', tool_name: 'TaskStop', tool_response: { task_id: 'A' } });
    r.hook({ hook_event_name: 'PreToolUse', tool_name: 'Read', agent_id: 'A' });
    expect(r.last().items).toEqual([]);
  });
});
