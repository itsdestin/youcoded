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
  /** Devices that run the chat now (a live session), and the ones writing a reply. */
  runs = new Set<string>(); replying = new Set<string>(); allow = new Set<string>(); started: string[] = [];
  add(me: string, mutate: Partial<MoveTargetPort> = {}): ChatMover {
    const port: MoveTargetPort = {
      runsHere: () => this.runs.has(me), replyRunning: () => this.replying.has(me), alwaysAllow: async () => this.allow.has(me),
      startHere: async () => { this.started.push(me); },
      takeOver: async (chat) => { this.takeOvers.push(me); if (this.take[me]) return this.take[me](chat); this.host = me; return { ok: true }; },
      precheck: async () => this.pre[me] ?? null,
      notes: async () => [],
      ...mutate,
    };
    const m = new ChatMover({
      self: me, port, nameOf: (h) => ({ [A]: 'Laptop', [B]: 'Desktop', [C]: 'Phone' } as Record<string, string>)[h] ?? null, isMember: (h) => this.members.has(h) && this.members.has(me), waitMs: 1000, tries: 3, hostOf: async () => this.host,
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
    const w = new World(); const a = w.add(A); w.add(B, { notes: async () => ['always-allow'] });
    expect(await settle(a.ask(B, CHAT, true))).toEqual({ ok: true, notes: ['always-allow'] });
    expect(w.takeOvers).toEqual([]); expect(w.host).toBe(A);
    w.pre[B] = 'project-missing';
    expect(await settle(a.ask(B, CHAT, true))).toMatchObject({ ok: false, reason: 'project-missing' });
  });
  it('a repeated request id does nothing twice and gets the same answer', async () => {
    const w = new World(); const b = w.add(B); const answers: unknown[] = [];
    w.add(A); w.movers.get(A)!.onFrame; // (A only listens)
    const ask = { id: 'req00001', chat: CHAT, check: false, role: 'take' as const };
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
    const first = b.serve(A, { id: 'req00001', chat: CHAT, check: false, role: 'take' });
    await vi.advanceTimersByTimeAsync(1);
    await b.serve(C, { id: 'req00002', chat: 'claude-code:other', check: false, role: 'take' });
    expect(w.sent.some((s) => s.kind === 'move.answer' && s.to === C)).toBe(true);
    release(); await first;
    expect(w.takeOvers).toEqual([B]); expect(w.host).toBe(B);
  });
  it('a frame with a stray field or a bad id is refused by the parser, never acted on', async () => {
    const w = new World(); const b = w.add(B);
    const bad = (body: unknown) => b.onFrame({ group: GROUP_MOVE, header: { kind: 'move.ask', from: Buffer.from(A, 'hex') }, body } as never);
    await expect(bad({ id: 'req00001', chat: CHAT, check: false, role: 'take', extra: 1 })).rejects.toBeDefined();
    await expect(bad({ id: 'x', chat: CHAT, check: false, role: 'take' })).rejects.toBeDefined();
    await expect(bad({ id: 'req00001', chat: 'bad chat!', check: false, role: 'take' })).rejects.toBeDefined();
    expect(w.takeOvers).toEqual([]);
  });
});

describe('a reply being written is never cut by a move', () => {
  it('the chat runs on the asker and a reply is running: refused by name, nothing taken over, no hold left', async () => {
    const w = new World(); const a = w.add(A); w.add(B); w.runs.add(A); w.replying.add(A);
    expect(await settle(a.move(B, CHAT))).toEqual({ ok: false, reason: 'reply-running', notes: [] });
    expect(w.takeOvers).toEqual([]); expect(w.host).toBe(A); expect(a.sendHeld(CHAT)).toBeNull();
  });
  it('a stale popup cannot bypass it: the move itself asks again, with no check before it', async () => {
    const w = new World(); const a = w.add(A); w.add(B); w.runs.add(A);
    expect(await settle(a.move(B, CHAT, true))).toMatchObject({ ok: true });   // the popup looked: no reply then
    w.replying.add(A);                                                       // a reply started meanwhile
    expect(await settle(a.move(B, CHAT))).toMatchObject({ ok: false, reason: 'reply-running' });
    expect(w.host).toBe(A);
  });
  it('from the moment the move asks, new messages for the chat are refused (naming the device) until it commits, and then no longer', async () => {
    const w = new World(); const a = w.add(A); w.add(B); w.runs.add(A);
    let during: string | null = 'unset';
    w.take[B] = async () => { during = a.sendHeld(CHAT); w.host = B; return { ok: true }; };
    expect(await settle(a.move(B, CHAT))).toMatchObject({ ok: true });
    expect(during).toBe('Desktop'); expect(a.sendHeld(CHAT)).toBeNull();
  });
  it('a refused or failed move lets the hold go at once', async () => {
    const w = new World(); const a = w.add(A); w.add(B); w.runs.add(A); w.pre[B] = 'project-missing';
    expect(await settle(a.move(B, CHAT))).toMatchObject({ ok: false, reason: 'project-missing' });
    expect(a.sendHeld(CHAT)).toBeNull();
  });
  it('a hold that nobody ends runs out on its own (a move that never finishes cannot lock the chat)', async () => {
    const w = new World(); const a = w.add(A);
    a.holdSends(CHAT); expect(a.sendHeld(CHAT)).toBe('another device');
    await vi.advanceTimersByTimeAsync(21_000);
    expect(a.sendHeld(CHAT)).toBeNull();
  });
  it('a check only looks: it takes no hold', async () => {
    const w = new World(); const a = w.add(A); w.add(B); w.runs.add(A);
    let seen = 'unset' as string | null;
    w.pre[B] = null; w.add(B, { precheck: async () => { seen = a.sendHeld(CHAT); return null; } });
    await settle(a.move(B, CHAT, true));
    expect(seen).toBeNull();
  });
  it('a chat running on a THIRD device: that device is asked, refuses while a reply runs, and takes no new messages once it says yes', async () => {
    const w = new World(); w.host = C; const a = w.add(A); w.add(B); const c = w.add(C); w.runs.add(C); w.replying.add(C);
    expect(await settle(a.move(B, CHAT))).toMatchObject({ ok: false, reason: 'reply-running' });
    expect(w.takeOvers).toEqual([]); expect(c.sendHeld(CHAT)).toBeNull();
    w.replying.delete(C);
    let heldDuring: string | null = null;
    w.take[B] = async () => { heldDuring = c.sendHeld(CHAT); w.host = B; return { ok: true }; };
    expect(await settle(a.move(B, CHAT))).toMatchObject({ ok: true });
    expect(heldDuring).toBe('another device');
    expect(c.sendHeld(CHAT)).toBeNull();   // let go by the asker once it finished
  });
  it('a third device that is off does not stop the move (it runs nothing for anyone)', async () => {
    const w = new World(); w.host = C; const a = w.add(A); w.add(B);          // C is not in the world: its frames go nowhere
    expect(await settle(a.move(B, CHAT))).toMatchObject({ ok: true }); expect(w.host).toBe(B);
  });
  it('"Continue here" while the other device is on asks it too', async () => {
    const w = new World(); w.host = C; const a = w.add(A); w.add(C); w.runs.add(C); w.replying.add(C);
    expect((await settle(a.prepare(CHAT, A, false)) as { refused: unknown }).refused).toMatchObject({ ok: false, reason: 'reply-running' });
  });
});

describe('what the person is told when the device the chat leaves has always-allow rules', () => {
  it('a chat running here with rules in its project says so (and one without does not)', async () => {
    const w = new World(); const a = w.add(A); w.add(B); w.runs.add(A);
    expect(await settle(a.move(B, CHAT, true))).toEqual({ ok: true, notes: [] });
    w.allow.add(A);
    expect(await settle(a.move(B, CHAT, true))).toEqual({ ok: true, notes: ['always-allow'] });
  });
});

describe('the target starts the chat', () => {
  it('after the take-over is committed it starts the chat there, once, before answering', async () => {
    const w = new World(); const a = w.add(A); w.add(B);
    expect(await settle(a.move(B, CHAT))).toMatchObject({ ok: true });
    expect(w.started).toEqual([B]);
  });
  it('a refused move starts nothing', async () => {
    const w = new World(); const a = w.add(A); w.add(B); w.pre[B] = 'model-missing';
    expect(await settle(a.move(B, CHAT))).toMatchObject({ ok: false, reason: 'model-missing' });
    expect(w.started).toEqual([]); expect(w.host).toBe(A);
  });
  it.each(['model-missing', 'signed-out', 'cannot-start', 'project-missing'] as const)('the named refusal "%s" leaves the chat where it was and starts nothing', async (why) => {
    const w = new World(); const a = w.add(A); w.add(B); w.pre[B] = why;
    expect(await settle(a.move(B, CHAT))).toMatchObject({ ok: false, reason: why });
    expect(w.host).toBe(A); expect(w.takeOvers).toEqual([]); expect(w.started).toEqual([]);
  });
  it('a start that fails after the commit is logged and does not undo the move (the log already names the target)', async () => {
    const w = new World(); const a = w.add(A); w.add(B, { startHere: async () => { throw new Error('boom'); } });
    expect(await settle(a.move(B, CHAT))).toMatchObject({ ok: true }); expect(w.host).toBe(B);
  });
});
