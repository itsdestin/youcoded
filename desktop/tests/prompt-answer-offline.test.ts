// @vitest-environment jsdom
// A setup card's button on a phone that has lost the computer: nothing was sent, so the card must not tick.
import { describe, it, expect, vi } from 'vitest';
import { answerPrompt } from '../src/renderer/state/prompt-input';

describe('answering a numbered prompt', () => {
  it('stays open and says so when the key could not be sent', async () => {
    (window as any).claude = { session: { sendInput: vi.fn(() => false) } };
    const complete = vi.fn();
    await expect(answerPrompt('s', { label: 'Yes, I trust this folder', input: '1' }, complete)).resolves.toMatchObject({ ok: false, reason: 'unreachable' });
    expect(complete).not.toHaveBeenCalled();
  });

  it.each([['a phone that sent it', true], ['a desktop, which answers nothing', undefined]])('ticks at once on %s', (_name, sent) => {
    (window as any).claude = { session: { sendInput: vi.fn(() => sent) } };
    const complete = vi.fn();
    expect(answerPrompt('s', { label: 'Yes', input: '1' }, complete)).toBeUndefined();
    expect(complete).toHaveBeenCalledTimes(1);
  });
});
