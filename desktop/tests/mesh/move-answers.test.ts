// Two answers of the move request that only a hand-made world can set up (move-chat.ts): what counts as "it moved" when no answer comes, and a cancel that arrives while the chat is being started.
// Run: nice -n 15 npx vitest run tests/mesh/move-answers.test.ts   (from desktop/)
import { describe, expect, it } from 'vitest';
import { ChatMover, type MoverOptions, type MoveTargetPort } from '../../src/main/mesh/move-chat';

const ME = 'a'.repeat(64); const OTHER = 'b'.repeat(64);
const ASKED = '1'.repeat(64); const SEEN = '2'.repeat(64);

function mover(port: Partial<MoveTargetPort>, o: Partial<MoverOptions> = {}) {
  const sent: Array<Record<string, unknown>> = [];
  const m = new ChatMover({
    self: ME, isMember: () => true, link: { follow: () => undefined, sendLive: (f: { body: Record<string, unknown> }) => { sent.push(f.body); return true; } } as never,
    setTimeout: (fn: () => void) => { const t = setTimeout(fn, 0); return { cancel: () => clearTimeout(t) }; },
    port: { takeOver: async () => ({ ok: true }), precheck: async () => null, notes: async () => [], hostNow: async () => ME, providerOf: () => null, runsHere: () => false, replyRunning: () => false, messageWaiting: () => false, ...port } as MoveTargetPort,
    ...o,
  });
  return { m, sent };
}

describe('a move nobody answered', () => {
  // the log names the target under another entry than the one asked about
  const run = async (after: boolean) => {
    let clock = 0; let asked = false;
    const { m } = mover({ leaseOf: async () => (asked ? SEEN : ASKED), builtAfter: async (_c, a, b) => after && a === SEEN && b === ASKED }, { hostOf: async () => { const h = asked ? OTHER : ME; return h; }, tries: 1, waitMs: 1, now: () => (clock += 20_000) });
    const p = m.ask(OTHER, 'claude-code:c'); await Promise.resolve(); await Promise.resolve(); asked = true;
    return p;
  };
  it('counts as moved only when the entry naming the target was built AFTER the one asked about', async () => {
    expect(await run(true)).toMatchObject({ ok: true });
    expect(await run(false), 'another entry that is not later proves nothing').toMatchObject({ ok: false, reason: 'no-answer' });
  });
});

describe('a cancel that arrives while the chat is being started', () => {
  it('is told it is too late, because the chat does start', async () => {
    let go!: () => void; const gate = new Promise<void>((r) => { go = r; });
    const { m, sent } = mover({ startHere: async () => { await gate; return true; } });
    const take = m.serve(OTHER, { id: 'take0001', chat: 'claude-code:c', check: false, role: 'take', from: OTHER, at: Date.now(), prov: '-', ref: '-' });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    await m.serve(OTHER, { id: 'stop0001', chat: 'claude-code:c', check: false, role: 'cancel', from: '-', at: Date.now(), prov: '-', ref: 'take0001' });
    go(); await take;
    expect(sent.find((a) => a.id === 'stop0001')).toMatchObject({ ok: false, reason: 'busy' });
    expect(sent.find((a) => a.id === 'take0001')).toMatchObject({ ok: true });
  });
});
