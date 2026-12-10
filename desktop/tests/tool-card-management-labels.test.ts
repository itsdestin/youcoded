// Cards that MANAGE a helper or a background task say what they do — never "Hiring a
// specialist" for a status check or a note, never a bare tool name (Destin, 2026-10-22:
// "checking the status of subagents or sending additional notes often still reports as
// 'hiring specialist', which makes it seem like were adding a new subagent when we arent").
// Covers the single card's label (friendlyToolDisplay) and the collapsed group's sentence
// (buildToolGroupHeadline), which must agree.
// WHY relations, not sentences: what matters is WHICH action gets WHICH label (different
// actions differ; only a real hire reads as a hire), not the exact words.
import { describe, it, expect } from 'vitest';
import { friendlyToolDisplay } from '../src/renderer/components/ToolCard';
import { buildToolGroupHeadline } from '../src/renderer/utils/tool-group-summary';

const card = (toolName: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ toolUseId: `t-${toolName}-${Math.random()}`, toolName, input, status: 'complete', ...extra } as any);

describe('native specialist management cards', () => {
  it('a list call reads as checking on specialists, not a hire', () => {
    const hire = friendlyToolDisplay(card('Task', { agent: 'worker', description: 'Fix it' }, { status: 'running' })).label;
    const done = friendlyToolDisplay(card('Task', { list: true })).label;
    const running = friendlyToolDisplay(card('Task', { list: true }, { status: 'running' })).label;
    expect(done).not.toMatch(/hir/i);
    expect(running).not.toMatch(/hir/i);
    expect(done).not.toBe(hire);
    expect(done).not.toBe(running);
  });

  it('a note to a running specialist is named from the call\'s own result', () => {
    const note = card('Task', { task_id: 'c1', prompt: 'also check the tests' }, { response: 'Steer delivered to Wren the Whistling Worker.' });
    // The target has since finished — the card still says what THIS call did.
    const d = friendlyToolDisplay(note, { taskTargetTitle: 'Wren', taskTargetRunning: false });
    expect(d.label).toContain('Wren');
    expect(d.label).not.toMatch(/hir/i);
    expect(d.detail).toContain('also check the tests');
  });

  it('a note, a resume and a stop each read differently from one another and from a hire', () => {
    const note = friendlyToolDisplay(
      card('Task', { task_id: 'c1', prompt: 'p' }, { response: 'Steer delivered to Wren the Whistling Worker.' }),
      { taskTargetTitle: 'Wren', taskTargetRunning: false },
    ).label;
    const resume = friendlyToolDisplay(card('Task', { task_id: 'c1', prompt: 'next brief' }, { response: 'REPORT: done' }), { taskTargetTitle: 'Wren' }).label;
    const stopping = friendlyToolDisplay(card('Task', { task_id: 'c1', interrupt: true }, { status: 'running' }), { taskTargetTitle: 'Wren' }).label;
    const stopped = friendlyToolDisplay(card('Task', { task_id: 'c1', interrupt: true }), { taskTargetTitle: 'Wren' }).label;
    const hire = friendlyToolDisplay(card('Task', { agent: 'worker', description: 'Fix it' }, { status: 'running' })).label;
    expect(new Set([note, resume, stopping, stopped, hire]).size).toBe(5);
    for (const l of [note, resume, stopping, stopped]) {
      expect(l).toContain('Wren');
      expect(l).not.toMatch(/hir/i);
    }
  });

  it('a real hire still reads as a hire', () => {
    const label = friendlyToolDisplay(card('Task', { agent: 'worker', description: 'Fix it' }, { status: 'running' })).label;
    expect(label).toMatch(/hir/i);
  });
});

describe('Claude Code helper and background-task cards', () => {
  it('SendMessage names the helper, and says differently when it resumed a finished one', () => {
    const sm = card('SendMessage', { to: 'a1', summary: 'Owner says keep it simple', message: 'long text' }, { response: '{"success":true}' });
    const sent = friendlyToolDisplay(sm, { targetLabel: 'Rewrite the plan' }).label;
    const resumed = friendlyToolDisplay(
      card('SendMessage', { to: 'a1', message: 'continue' }, { response: '{"success":true,"message":"Resuming agent a1","resumedAgentId":"a1"}' }),
      { targetLabel: 'Rewrite the plan' },
    ).label;
    expect(sent).toContain('Rewrite the plan');
    expect(resumed).toContain('Rewrite the plan');
    expect(sent).not.toBe(resumed);
    // Unknown target still gets a readable label rather than blank/undefined.
    const unknown = friendlyToolDisplay(card('SendMessage', { to: 'zz' })).label;
    expect(unknown.length).toBeGreaterThan(0);
    expect(unknown).not.toMatch(/undefined/);
  });

  it('TaskStop and TaskOutput name what they act on, falling back to TaskStop\'s own result', () => {
    expect(friendlyToolDisplay(card('TaskStop', { task_id: 'b1' }), { targetLabel: 'Start the dev server' }).label).toContain('Start the dev server');
    const fromResult = card('TaskStop', { task_id: 'b1' }, { response: '{"message":"Successfully stopped task: b1 (Fetch the ROM seed)","task_id":"b1"}' });
    const stopped = friendlyToolDisplay(fromResult).label;
    expect(stopped).toContain('Fetch the ROM seed');
    // A failed stop must not claim it stopped.
    const failed = friendlyToolDisplay(card('TaskStop', { task_id: 'b1' }, { status: 'failed' })).label;
    expect(failed).not.toBe(stopped);
    expect(failed).toMatch(/n't|not|fail/i);
    const checking = friendlyToolDisplay(card('TaskOutput', { task_id: 'b1', block: true }, { status: 'running' }), { targetLabel: 'Run the tests' }).label;
    expect(checking).toContain('Run the tests');
  });

  it('a watcher, a check-back and a workflow read in plain words', () => {
    const watching = friendlyToolDisplay(card('Monitor', { description: 'SSH probe result' }, { ccBackground: { taskId: 'm', status: 'running' } })).label;
    const stoppedWatching = friendlyToolDisplay(card('Monitor', { description: 'x' }, { ccBackground: { taskId: 'm', status: 'stopped' } })).label;
    expect(watching).not.toBe(stoppedWatching);
    // WHY kept: the wake-up delay is bucketed into minutes; a 180s delay must say 3.
    expect(friendlyToolDisplay(card('ScheduleWakeup', { delaySeconds: 180, reason: 'waiting on CI' })).label).toMatch(/\b3\b/);
    expect(friendlyToolDisplay(card('ScheduleWakeup', { stop: true })).label)
      .not.toBe(friendlyToolDisplay(card('ScheduleWakeup', { delaySeconds: 180, reason: 'x' })).label);
    // The script's name is parsed out of its source.
    expect(friendlyToolDisplay(card('Workflow', { script: "export const meta = {\n  name: 'deep-research'," })).detail).toContain('deep-research');
  });

  it('native BashOutput / KillShell name the command', () => {
    expect(friendlyToolDisplay(card('BashOutput', {})).label.length).toBeGreaterThan(0);
    expect(friendlyToolDisplay(card('KillShell', { shell_id: 'sh-1' }), { targetLabel: 'Start the dev server' }).label).toContain('Start the dev server');
  });
});

describe('the collapsed group sentence agrees', () => {
  it('a hire, a status check and a note are three different things', () => {
    const headline = buildToolGroupHeadline([
      card('Task', { list: true }),
      card('Task', { task_id: 'c1', prompt: 'p' }, { response: 'Steer delivered to Wren.' }),
    ]);
    // WHY facts not sentence: neither action reads as a hire, and the group is not worded like a real hire's group.
    const hireOnly = buildToolGroupHeadline([card('Task', { agent: 'worker', description: 'Fix it' })]);
    expect(headline).not.toBe(hireOnly);
    expect(headline).not.toMatch(/brought in/i);
    expect(hireOnly).toMatch(/brought in/i); // the hire wording the others must not borrow
  });

  it('a follow-up still in flight is named neither a note nor a resume until its result says which', () => {
    const headline = buildToolGroupHeadline([card('Task', { task_id: 'c1', prompt: 'p' }, { status: 'running' })]);
    expect(headline).not.toMatch(/note|resum|hir|brought in/i);
    // ...and it differs from the same call once its result says it was a note.
    const settled = buildToolGroupHeadline([card('Task', { task_id: 'c1', prompt: 'p' }, { response: 'Steer delivered to Wren.' })]);
    expect(headline).not.toBe(settled);
  });

  it('background checks and stops are not "used a tool"', () => {
    const headline = buildToolGroupHeadline([card('TaskOutput', { task_id: 'b' }), card('TaskStop', { task_id: 'b' })]);
    expect(headline).not.toMatch(/used a tool/i);
    // Both a check and a stop are in it: dropping the stop changes the sentence.
    expect(headline).not.toBe(buildToolGroupHeadline([card('TaskOutput', { task_id: 'b' })]));
  });
});
