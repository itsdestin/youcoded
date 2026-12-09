import { describe, it, expect, vi } from 'vitest';
import { answerAfterStoppedRefusal, isStoppedRefusal, mayTypeNow, type TypingChecks } from '../src/main/claude-stopped-refusal';

const STOPPED = { status: 'rejected', message: 'Claude Code refused: the session was stopped and nobody has sent input since' } as const;
const checks = (over: Partial<TypingChecks> = {}): TypingChecks => ({ waitMessageBox: async () => true, boxDraft: () => '', working: () => false, ...over });

describe('answer to a command Claude Code refused after Stop', () => {
  it('recognises only the definite stopped refusal', () => {
    expect(isStoppedRefusal(STOPPED)).toBe(true);
    expect(isStoppedRefusal({ status: 'rejected', message: 'Control expired before handoff' })).toBe(false);
    expect(isStoppedRefusal({ status: 'unknown', message: STOPPED.message })).toBe(false);
  });
  it.each(['compact', 'model'])('/%s: at an idle, empty message box the screen is told to type it', async (command) => {
    expect(await answerAfterStoppedRefusal({ kind: 'command', command }, STOPPED, checks(), 's')).toEqual({ status: 'unavailable' });
  });
  it.each([
    ['the reply is still being written', { working: () => true }],
    ['the terminal is not at its message box', { waitMessageBox: async () => false }],
    ['the message box has text in it', { boxDraft: () => 'half a thought' }],
    ['the box cannot be read', { boxDraft: () => null }],
  ])('keeps the loud refusal when %s', async (_why, over) => {
    expect(await answerAfterStoppedRefusal({ kind: 'command', command: 'model' }, STOPPED, checks(over as Partial<TypingChecks>), 's')).toEqual(STOPPED);
  });
  it('never touches other refusals, other commands or answers that worked', async () => {
    const wait = vi.fn(async () => true);
    const c = checks({ waitMessageBox: wait });
    const other = { status: 'rejected', message: 'Control expired before handoff' } as const;
    expect(await answerAfterStoppedRefusal({ kind: 'command', command: 'compact' }, other, c, 's')).toEqual(other);
    expect(await answerAfterStoppedRefusal({ kind: 'send-text' }, STOPPED, c, 's')).toEqual(STOPPED);
    expect(await answerAfterStoppedRefusal({ kind: 'command', command: 'clear' }, STOPPED, c, 's')).toEqual(STOPPED);
    expect(await answerAfterStoppedRefusal({ kind: 'command', command: 'model' }, { status: 'accepted', requestId: 'r' }, c, 's')).toMatchObject({ status: 'accepted' });
    expect(wait).not.toHaveBeenCalled();
  });
  it('mayTypeNow says no when the reading is unavailable', async () => {
    expect(await mayTypeNow(checks({ boxDraft: () => null }), 's')).toBe(false);
  });
});
