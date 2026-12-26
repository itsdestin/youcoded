import { describe, it, expect, vi } from 'vitest';
import { hereReporter } from '../src/renderer/state/inbox-here';

describe('saying the person is here', () => {
  it('speaks for real input only, at most once a minute, and tries again when it was not noted', async () => {
    let now = 0;
    let noted = true;
    const send = vi.fn(async () => noted);
    const report = hereReporter(send, () => now);
    report({ isTrusted: false });
    expect(send).not.toHaveBeenCalled();
    report({ isTrusted: true });
    now = 59_999;
    report({ isTrusted: true });
    expect(send).toHaveBeenCalledTimes(1);
    now = 60_000;
    noted = false;
    report({ isTrusted: true });
    await Promise.resolve();
    await Promise.resolve();
    now = 60_001;
    report({ isTrusted: true });
    expect(send).toHaveBeenCalledTimes(3);
  });
});
