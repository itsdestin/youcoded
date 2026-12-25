// "Move to" and "start a chat there" on a slow link: the answer waits in line behind what the other device is already sending, so silence is not counted while it is sending.
import { describe, expect, it, vi } from 'vitest';
import { NewChats } from '../../src/main/mesh/new-chat';
import { ChatMover } from '../../src/main/mesh/move-chat';

vi.setConfig({ testTimeout: 60_000 });
const THERE = 'ab'.repeat(16); const HERE = 'cd'.repeat(16);
const timers = { setTimeout: (fn: () => void, ms: number) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; }, now: () => Date.now() };

describe('a new chat on another device', () => {
  const chats = (sending: () => boolean, asks: unknown[]) => new NewChats({ self: HERE, isMember: () => true, ...timers, waitMs: 20, tries: 2, sending, link: { sendLive: (a: unknown) => { asks.push(a); return true; } }, store: { load: async () => [], save: async () => {} }, port: {} } as never);
  it('keeps asking while that device is sending, and gives up once it is silent', async () => {
    const asks: unknown[] = []; let sending = true;
    let done: unknown;
    void chats(() => sending, asks).offer(THERE).then((r) => { done = r; });
    await new Promise((r) => setTimeout(r, 250));
    expect(done).toBeUndefined();
    expect(asks.length).toBeGreaterThan(4);
    sending = false;
    await vi.waitFor(() => expect(done).toEqual({ ok: false, reason: 'no-answer' }));
  });
});

describe('a move', () => {
  const mover = (sending: () => boolean, asks: unknown[]) => new ChatMover({ self: HERE, isMember: () => true, ...timers, waitMs: 20, tries: 2, sending, needsUpdate: () => false, nameOf: () => 'Laptop', link: { sendLive: (a: unknown) => { asks.push(a); return true; } }, port: { hostNow: async () => THERE } } as never);
  it('keeps asking the running device while it is sending, and gives up once it is silent', async () => {
    const asks: unknown[] = []; let sending = true;
    let done: { ok: boolean; reason?: string } | undefined;
    void mover(() => sending, asks).move(HERE, 'claude-code:x', { check: true }).then((r) => { done = r as never; });
    await new Promise((r) => setTimeout(r, 250));
    expect(done).toBeUndefined();
    sending = false;
    await vi.waitFor(() => expect(done).toEqual({ ok: false, reason: 'no-answer' }));
  });
});
