import { describe, it, expect } from 'vitest';
import { backgroundStatus, describeAsk, describeWait, statusText } from '../src/main/background-status';
import type { SessionSummary } from '../src/shared/session-summary-types';

const sum = (o: Partial<SessionSummary> = {}): SessionSummary =>
  ({ working: false, awaitingCount: 0, attention: 'ok', hasHistory: true, queuedCount: 0, started: true, ...o });

const run = (summaries: Record<string, SessionSummary>) => backgroundStatus({ summaries, nameOf: (id) => `Name ${id}`, askTextOf: () => 'Wants to run: ls' });

describe('statusText', () => {
  it('shows only non-zero parts, or Ready', () => {
    expect(statusText(0, 0, 0)).toBe('Ready');
    expect(statusText(2, 1, 3)).toBe('2 working · 1 waiting for you · 3 done');
    expect(statusText(0, 0, 1)).toBe('1 done');
  });
});

describe('the phone notification counts', () => {
  it('working and waiting sessions, and who needs you', () => {
    const s = run({ a: sum({ working: true }), b: sum({ working: true, awaitingCount: 1 }), c: sum() });
    expect(s).toMatchObject({ working: 1, waiting: 1, done: 0, text: '1 working · 1 waiting for you' });
    expect(s.needs).toEqual([{ sessionId: 'b', name: 'Name b', text: 'Wants to run: ls' }]);
  });

  it('"done" is exactly the conversations with a blue light', () => {
    expect(run({ a: sum({ ready: true }), b: sum(), c: sum({ ready: true, working: true }) })).toMatchObject({ done: 1, working: 1 });
  });

  it('a reply with something still running counts as working', () => {
    expect(run({ a: sum({ holding: true }) }).text).toBe('1 working');
  });
});

describe('what a waiting conversation wants', () => {
  it('never says approval when there is nothing to approve', () => {
    expect(describeWait(undefined, sum({ awaitingCount: 1, haltedCount: 1, note: 'Needs your answer' }))).toBe('Needs your answer');
    expect(describeWait(undefined, sum({ awaitingCount: 1, haltedCount: 1 }))).toBe('Waiting for you');
    expect(describeWait(undefined, sum({ awaitingCount: 1 }))).toBe('Waiting for your password');
    expect(describeWait(undefined, sum({ attention: 'stalled', note: 'Draft ready' }))).toBe('Waiting for you');
    expect(run({ a: sum({ working: true, attention: 'stalled' }) })).toMatchObject({ working: 0, waiting: 1 });
    expect(describeWait({ payload: { tool_name: 'Bash', tool_input: { command: 'ls' } } }, sum({ awaitingCount: 2, haltedCount: 1 }))).toBe('Wants to run: ls');
  });
});

describe('describeAsk', () => {
  it('reads commands, files, questions and falls back', () => {
    // WHY: a command is named whole; a file is named by its file name alone (no folders).
    expect(describeAsk({ payload: { tool_name: 'Bash', tool_input: { command: 'rm x' } } })).toContain('rm x');
    const edit = describeAsk({ payload: { tool_name: 'Edit', tool_input: { file_path: 'C:\\Users\\sam\\plan.docx' } } });
    expect(edit).toContain('plan.docx');
    expect(edit).not.toContain('sam');
  });

  it('says a plan is waiting, not the tool\'s internal name', () => {
    expect(describeAsk({ payload: { tool_name: 'ExitPlanMode', tool_input: { plan: '# Plan' } } })).toContain('Has a plan for');
  });

  it('keeps forward-slash paths working', () => {
    const slash = describeAsk({ payload: { tool_name: 'Edit', tool_input: { file_path: '/a/b.ts' } } });
    expect(slash).toContain('b.ts');
    expect(slash).not.toContain('/a/');
    expect(describeAsk({ payload: { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which one?' }] } } })).toBe('Which one?');
    expect(describeAsk(undefined)).toBe('Waiting for your approval');
    expect(describeAsk({ payload: { tool_name: 'Bash', tool_input: { command: 'x'.repeat(300) } } }).length).toBe(120);
  });
});
