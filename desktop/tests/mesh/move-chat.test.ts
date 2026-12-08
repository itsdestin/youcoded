// "Run it there" (watching deck 2, T-3..T-5): moving a chat to another device that is on. The engine's promise: after any move, or any failure at any step, the chat is on EXACTLY ONE device.
// A tiny pretend world stands in for the control log: `host` is the one device it names; the target's take-over is the only thing that changes it (that is the real commit point).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatMover, GROUP_MOVE, type MoveRefusal, type MoveTargetPort } from '../../src/main/mesh/move-chat';

const A = 'aa'.repeat(16); const B = 'bb'.repeat(16); const C = 'cc'.repeat(16);
const CHAT = 'claude-code:abc';

class World {
  host = A;
  members = new Set([A, B, C]);
  movers = new Map<string, ChatMover>();
  /** Frames to drop on their way (to test a lost answer). */
  drop: Array<(kind: string, to: string) => boolean> = [];
  sent: Array<{ kind: string; to: string }> = [];
  takeOvers: string[] = [];
  /** What each device's own take-over does; default: commits (host becomes that device). */
  take: Record<string, (chat: string) => Promise<{ ok: true } | { ok: false; reason: MoveRefusal }>> = {};
  pre: Record<string, MoveRefusal | null> = {};
  add(me: string, mutate: Partial<MoveTargetPort> = {}): ChatMover {
    const port: MoveTargetPort = {
      takeOver: async (chat) => { this.takeOvers.push(me); if (this.take[me]) return this.take[me](chat); this.host = me; return { ok: true }; },
      precheck: async () => this.pre[me] ?? null,
      notes: async () => [],
      ...mutate,
    };
    const m = new ChatMover({
      self: me, port, isMember: (h) => this.members.has(h) && this.members.has(me), waitMs: 1000, tries: 3, hostOf: async () => this.host,
      setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; },
      link: { sendLive: ({ kind, body, to }) => {
        const dest = (to as Buffer).toString('hex');
        this.sent.push({ kind, to: dest });
        if (!this.movers.has(dest)) return false;
        if (this.drop.some((d) => d(kind, dest))) return true;
        queueMicrotask(() => { void this.movers.get(dest)!.onFrame({ group: GROUP_MOVE, header: { kind, from: Buffer.from(me, 'hex') }, body } as never); });
        return true;
      } },
    });
    this.movers.set(me, m);
    return m;
  }
}
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
const settle = async (p: Promise<unknown>) => { const r = p.then((v) => v, (e) => e); await vi.advanceTimersByTimeAsync(10_000); return r; };

describe('moving a chat to another device', () => {
  it('the target takes it over and says ok: the chat is on the target and nowhere else', async () => {
    const w = new World(); const a = w.add(A); w.add(B);
    expect(await settle(a.ask(B, CHAT))).toEqual({ ok: true, notes: [] });
    expect(w.host).toBe(B);
    expect(w.takeOvers).toEqual([B]);
  });
  it('a refusal by name leaves the chat where it was and nothing was taken over', async () => {
    const w = new World(); const a = w.add(A); w.add(B); w.pre[B] = 'project-missing';
    expect(await settle(a.ask(B, CHAT))).toEqual({ ok: false, reason: 'project-missing', notes: [] });
    expect(w.host).toBe(A); expect(w.takeOvers).toEqual([]);
  });
  it('a take-over that fails before it commits leaves the chat in place and is named', async () => {
    const w = new World(); const a = w.add(A); w.add(B); w.take[B] = async () => ({ ok: false, reason: 'chat-unreachable' });
    expect(await settle(a.ask(B, CHAT))).toMatchObject({ ok: false, reason: 'chat-unreachable' });
    expect(w.host).toBe(A);
  });
  it('a port that throws is the general "error" and the chat stays put', async () => {
    const w = new World(); const a = w.add(A); w.add(B); w.take[B] = async () => { throw new Error('disk'); };
    expect(await settle(a.ask(B, CHAT))).toMatchObject({ ok: false, reason: 'error' });
    expect(w.host).toBe(A);
  });
  it('a check asks every question and changes nothing', async () => {
    const w = new World(); const a = w.add(A); w.add(B, { notes: async () => ['model-missing'] });
    expect(await settle(a.ask(B, CHAT, true))).toEqual({ ok: true, notes: ['model-missing'] });
    expect(w.takeOvers).toEqual([]); expect(w.host).toBe(A);
    w.pre[B] = 'project-missing';
    expect(await settle(a.ask(B, CHAT, true))).toMatchObject({ ok: false, reason: 'project-missing' });
  });
  it('a repeated request id does nothing twice and gets the same answer', async () => {
    const w = new World(); const b = w.add(B); const answers: unknown[] = [];
    w.add(A); w.movers.get(A)!.onFrame; // (A only listens)
    const ask = { id: 'req00001', chat: CHAT, check: false };
    await b.serve(A, ask); await b.serve(A, ask);
    expect(w.takeOvers).toEqual([B]); answers.push(w.sent.filter((s) => s.kind === 'move.answer').length);
    expect(answers).toEqual([2]);
  });
  it('a target that restarted between the take-over and its answer says ok to the repeat (it is already the host)', async () => {
    const w = new World(); const a = w.add(A);
    let firstAnswerLost = true;
    w.drop.push((kind) => { if (kind === 'move.answer' && firstAnswerLost) { firstAnswerLost = false; return true; } return false; });
    w.add(B, { takeOver: async () => { w.takeOvers.push(B); w.host = B; return { ok: true }; } });
    // the first answer is lost; the asker repeats the SAME id; the target's memory answers it
    expect(await settle(a.ask(B, CHAT))).toEqual({ ok: true, notes: [] });
    expect(w.host).toBe(B); expect(w.takeOvers).toEqual([B]);
    // a brand new target process (empty memory) given the same id again: its own take-over finds "already the host" and says ok, still one device
    const b2 = new World(); const a2 = b2.add(A); b2.host = B; b2.add(B, { takeOver: async () => ({ ok: true }) });
    expect(await settle(a2.ask(B, CHAT))).toEqual({ ok: true, notes: [] });
    expect(b2.host).toBe(B);
  });
  it('the target killed AFTER committing and silent forever: the asker reads the control log and reports the move as done, not failed', async () => {
    const w = new World(); const a = w.add(A);
    w.add(B, { takeOver: async () => { w.host = B; return { ok: true }; } });
    w.drop.push((kind) => kind === 'move.answer');
    expect(await settle(a.ask(B, CHAT))).toEqual({ ok: true, notes: [] });
    expect(w.host).toBe(B);
  });
  it('the target killed BEFORE committing: no answer, the control log still names the asker, so it says "no answer" and keeps the chat', async () => {
    const w = new World(); const a = w.add(A); w.add(B);
    w.drop.push((kind) => kind === 'move.ask');
    expect(await settle(a.ask(B, CHAT))).toEqual({ ok: false, reason: 'no-answer', notes: [] });
    expect(w.host).toBe(A); expect(w.takeOvers).toEqual([]);
  });
  it('a removed device is not served and does nothing', async () => {
    const w = new World(); const a = w.add(A); w.add(B); w.members.delete(A);
    expect(await settle(a.ask(B, CHAT))).toMatchObject({ ok: false, reason: 'no-answer' });
    expect(w.takeOvers).toEqual([]); expect(w.host).toBe(A);
  });
  it('a device that is not connected is "offline" at once', async () => {
    const w = new World(); const a = w.add(A);
    expect(await settle(a.ask(C, CHAT))).toEqual({ ok: false, reason: 'offline', notes: [] });
  });
  it('a target takes one chat at a time: a second, different request meanwhile is "busy" and changes nothing', async () => {
    const w = new World(); const b = w.add(B); w.add(A); w.add(C);
    let release!: () => void;
    w.take[B] = () => new Promise((res) => { release = () => { w.host = B; res({ ok: true }); }; });
    const first = b.serve(A, { id: 'req00001', chat: CHAT, check: false });
    await vi.advanceTimersByTimeAsync(1);
    await b.serve(C, { id: 'req00002', chat: 'claude-code:other', check: false });
    expect(w.sent.some((s) => s.kind === 'move.answer' && s.to === C)).toBe(true);
    release(); await first;
    expect(w.takeOvers).toEqual([B]); expect(w.host).toBe(B);
  });
  it('a frame with a stray field or a bad id is refused by the parser, never acted on', async () => {
    const w = new World(); const b = w.add(B);
    const bad = (body: unknown) => b.onFrame({ group: GROUP_MOVE, header: { kind: 'move.ask', from: Buffer.from(A, 'hex') }, body } as never);
    await expect(bad({ id: 'req00001', chat: CHAT, check: false, extra: 1 })).rejects.toBeDefined();
    await expect(bad({ id: 'x', chat: CHAT, check: false })).rejects.toBeDefined();
    await expect(bad({ id: 'req00001', chat: 'bad chat!', check: false })).rejects.toBeDefined();
    expect(w.takeOvers).toEqual([]);
  });
});
