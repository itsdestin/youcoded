// A summary request is billed even when its answer is junk and retried, or the whole
// summary fails. Every billed request must reach the committed compact-summary event.
import { describe, it, expect } from 'vitest';
import { makeSession, scriptModel, FAKE_SUMMARY } from './helpers/harness-fakes';

function seed(session: any) {
  session.seedHistory([{ role: 'user', content: 'old ' + 'x'.repeat(9000) },
    { role: 'assistant', content: 'ack' }, { role: 'user', content: 'next' },
    { role: 'assistant', content: 'ack' }, { role: 'user', content: 'latest' }] as any);
}

describe('summary usage accounting', () => {
  it('counts a junk first summary plus the retry', async () => {
    const model = scriptModel([{ text: 'ok', usage: { inputTokens: 1000, outputTokens: 7 } },
      { text: FAKE_SUMMARY, usage: { inputTokens: 40, outputTokens: 3 } }]);
    const events: any[] = [];
    const session = makeSession({ contextLength: 8192, model, onEvent: (e: any) => events.push(e) });
    seed(session);
    (session as any).abort = new AbortController();
    const s = session as any;
    const junk = { text: 'x', usage: { inputTokens: 100, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0 } };
    const good = { text: FAKE_SUMMARY, usage: { inputTokens: 40, outputTokens: 3, cacheReadTokens: 0, cacheCreationTokens: 0 } };
    const replies = [junk, good];
    s.summary.generate = async () => replies.shift();
    try { expect(await s.maybeCompact(model, {}, true)).toBe(true); } finally { s.abort = null; }
    const ev = events.find(e => e.type === 'compact-summary');
    expect(ev.data.usage.inputTokens).toBe(140);
    expect(ev.data.usage.outputTokens).toBe(8);
  });

  it('carries the bill of a fully failed summary to the next committed one', async () => {
    const model = scriptModel([{ text: 'ok' }]);
    const events: any[] = [];
    const session = makeSession({ contextLength: 8192, model, onEvent: (e: any) => events.push(e) });
    seed(session);
    const s = session as any;
    const u = (n: number) => ({ inputTokens: n, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 });
    const replies: any[] = [{ text: '', threw: true, usage: u(100) }, { text: '', threw: true, usage: u(100) }, { text: FAKE_SUMMARY, usage: u(7) }];
    s.summary.generate = async () => replies.shift();
    s.abort = new AbortController();
    try {
      expect(await s.maybeCompact(model, {}, true)).toBe(false);
      s.failedCompactionRevision = -1;
      expect(await s.maybeCompact(model, {}, true)).toBe(true);
    } finally { s.abort = null; }
    const ev = events.find(e => e.type === 'compact-summary');
    expect(ev.data.usage.inputTokens).toBe(207);
  });
});
