import { describe, it, expect, vi } from 'vitest';
import { answerAfterStoppedRefusal, chatIsIdle, isStoppedRefusal, mayTypeNow, type TypingChecks } from '../src/main/claude-stopped-refusal';

const STOPPED = { status: 'rejected', message: 'Claude Code refused: the session was stopped and nobody has sent input since' } as const;
const checks = (over: Partial<TypingChecks> = {}): TypingChecks => ({ waitMessageBox: async () => true, boxDraft: () => '', working: () => false, turnActive: () => false, ...over });

describe('answer to a command Claude Code refused after Stop', () => {
  it('recognises only the definite stopped refusal', () => {
    expect(isStoppedRefusal(STOPPED)).toBe(true);
    expect(isStoppedRefusal({ status: 'rejected', message: 'Control expired before handoff' })).toBe(false);
    expect(isStoppedRefusal({ status: 'unknown', message: STOPPED.message })).toBe(false);
  });
  it('the one idle condition needs all three parts', () => {
    expect(chatIsIdle({ turnActive: false, working: false, messageBox: true })).toBe(true);
    expect(chatIsIdle({ turnActive: true, working: false, messageBox: true })).toBe(false);
    expect(chatIsIdle({ turnActive: false, working: true, messageBox: true })).toBe(false);
    expect(chatIsIdle({ turnActive: false, working: false, messageBox: false })).toBe(false);
  });
  it.each([['compact', undefined, '/compact\r'], ['model', 'haiku', '/model haiku\r']])('/%s: at an idle, empty message box the host types the person\'s own line, once', async (command, args, line) => {
    const type = vi.fn(() => true);
    const out = await answerAfterStoppedRefusal({ kind: 'command', command, ...(args ? { args } : {}) }, STOPPED, checks(), 's', type);
    expect(out.status).toBe('accepted'); expect(type).toHaveBeenCalledExactlyOnceWith(line);
  });
  it.each([
    ['the reply is still being written', { working: () => true }],
    ['Claude Code still reports a turn', { turnActive: () => true }],
    ['the terminal is not at its message box', { waitMessageBox: async () => false }],
    ['the message box has text in it', { boxDraft: () => 'half a thought' }],
    ['the box cannot be read', { boxDraft: () => null }],
  ])('keeps the loud refusal and types nothing when %s', async (_why, over) => {
    const type = vi.fn(() => true);
    expect(await answerAfterStoppedRefusal({ kind: 'command', command: 'model' }, STOPPED, checks(over as Partial<TypingChecks>), 's', type)).toEqual(STOPPED);
    expect(type).not.toHaveBeenCalled();
  });
  it('keeps the refusal when the terminal refuses the write', async () => {
    expect(await answerAfterStoppedRefusal({ kind: 'command', command: 'compact' }, STOPPED, checks(), 's', () => false)).toEqual(STOPPED);
  });
  it('never touches other refusals, other commands or answers that worked', async () => {
    const wait = vi.fn(async () => true); const type = vi.fn(() => true);
    const c = checks({ waitMessageBox: wait });
    const other = { status: 'rejected', message: 'Control expired before handoff' } as const;
    expect(await answerAfterStoppedRefusal({ kind: 'command', command: 'compact' }, other, c, 's', type)).toEqual(other);
    expect(await answerAfterStoppedRefusal({ kind: 'send-text' }, STOPPED, c, 's', type)).toEqual(STOPPED);
    expect(await answerAfterStoppedRefusal({ kind: 'command', command: 'clear' }, STOPPED, c, 's', type)).toEqual(STOPPED);
    expect(await answerAfterStoppedRefusal({ kind: 'command', command: 'model' }, { status: 'accepted', requestId: 'r' }, c, 's', type)).toMatchObject({ status: 'accepted' });
    expect(wait).not.toHaveBeenCalled(); expect(type).not.toHaveBeenCalled();
  });
  it('mayTypeNow says no when the reading is unavailable', async () => {
    expect(await mayTypeNow(checks({ boxDraft: () => null }), 's')).toBe(false);
  });
});
