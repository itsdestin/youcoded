// "Run it there" (watching deck 2, T-3..T-5): moving a chat to another device that is on. The engine's promise: after any move, or any failure at any step, the chat is on EXACTLY ONE device.
// A tiny pretend world stands in for the control log: `host` is the one device it names; the target's take-over is the only thing that changes it (that is the real commit point).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatMover, GROUP_MOVE, type MoveRefusal, type MoveTargetPort } from '../../src/main/mesh/move-chat';

const A = 'aa'.repeat(16); const B = 'bb'.repeat(16); const C = 'cc'.repeat(16);
/** The fields every request carries besides its role (the device that runs the chat in this world, made now, no provider). */
const FULL = () => ({ from: A, at: Date.now(), prov: '-', ref: '-' });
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
  runs = new Set<string>(); replying = new Set<string>(); started: string[] = []; prov = new Map<string, string>(); waiting = new Set<string>();
  readonly logs: string[] = [];
  add(me: string, mutate: Partial<MoveTargetPort> = {}): ChatMover {
    const port: MoveTargetPort = {
      runsHere: () => this.runs.has(me), replyRunning: () => this.replying.has(me),
      startHere: async () => { this.started.push(me); },
      takeOver: async (chat) => { this.takeOvers.push(me); if (this.take[me]) return this.take[me](chat); this.host = me; return { ok: true }; },
      precheck: async () => this.pre[me] ?? null, messageWaiting: () => this.waiting.has(me),
      hostNow: async () => this.host, providerOf: () => this.prov.get(me) ?? null,
      notes: async () => [],
      ...mutate,
    };
    const m = new ChatMover({
      self: me, port, nameOf: (h) => ({ [A]: 'Laptop', [B]: 'Desktop', [C]: 'Phone' } as Record<string, string>)[h] ?? null, isMember: (h) => this.members.has(h) && this.members.has(me), waitMs: 1000, tries: 3, hostOf: async () => this.host, log: (e, f) => { this.logs.push(`${e} ${JSON.stringify(f ?? {})}`); },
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
const settle = async (p: Promise<unknown>) => { const r = p.then((v) => v, (e) => e); await vi.advanceTimersByTimeAsync(40_000); return r; };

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
  it('a take-over the log has not settled yet is waited for, not answered "not moved"', async () => {
    const w = new World(); const a = w.add(A);
    let unsettled = 0;
    w.add(B, { hostNow: async () => (w.host === B && unsettled++ < 3 ? 'pending' : w.host) });
    expect(await settle(a.ask(B, CHAT))).toEqual({ ok: true, notes: [] });
    expect(w.host).toBe(B);
  });
  it('a port that throws is the general "error" and the chat stays put', async () => {
    const w = new World(); const a = w.add(A); w.add(B); w.take[B] = async () => { throw new Error('disk'); };
    expect(await settle(a.ask(B, CHAT))).toMatchObject({ ok: false, reason: 'error' });
    expect(w.host).toBe(A);
  });
  it('a check asks every question and changes nothing', async () => {
    const w = new World(); const a = w.add(A); w.add(B);
    expect(await settle(a.ask(B, CHAT, true))).toEqual({ ok: true, notes: [] });
    expect(w.takeOvers).toEqual([]); expect(w.host).toBe(A);
    w.pre[B] = 'project-missing';
    expect(await settle(a.ask(B, CHAT, true))).toMatchObject({ ok: false, reason: 'project-missing' });
  });
  it('a repeated request id does nothing twice and gets the same answer', async () => {
    const w = new World(); const b = w.add(B); const answers: unknown[] = [];
    w.add(A); w.movers.get(A)!.onFrame; // (A only listens)
    const ask = { id: 'req00001', chat: CHAT, check: false, role: 'take' as const, ...FULL() };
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
    const moved = a.ask(B, CHAT); await vi.advanceTimersByTimeAsync(150_000);
    expect(await moved).toEqual({ ok: true, notes: [] });
    expect(w.host).toBe(B);
  });
  // WHY (review): a slow take-over plus the wait for the program to come up outlasted the three tries; the log already named the target, so the asker ended its own session and then never heard "cannot start"
  it('keeps listening while the target is still starting the chat, and hears that it could not', async () => {
    const w = new World(); const a = w.add(A);
    w.add(B, { startHere: async () => { await new Promise((r) => setTimeout(r, 30_000)); return false; } });
    let answer: unknown; void a.ask(B, CHAT).then((r) => { answer = r; });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(answer).toBeUndefined();   // not "moved" on the log's word alone
    await vi.advanceTimersByTimeAsync(20_000);
    expect(answer).toMatchObject({ ok: false, reason: 'cannot-start' });
  });
  it('a start that is slow and works is reported the moment the target says so', async () => {
    const w = new World(); const a = w.add(A);
    w.add(B, { startHere: async () => { await new Promise((r) => setTimeout(r, 30_000)); return true; } });
    let answer: unknown; void a.ask(B, CHAT).then((r) => { answer = r; });
    await vi.advanceTimersByTimeAsync(30_100);
    expect(answer).toEqual({ ok: true, notes: [] });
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
    const first = b.serve(A, { id: 'req00001', chat: CHAT, check: false, role: 'take', ...FULL() });
    await vi.advanceTimersByTimeAsync(1);
    await b.serve(C, { id: 'req00002', chat: 'claude-code:other', check: false, role: 'take', ...FULL() });
    expect(w.sent.some((s) => s.kind === 'move.answer' && s.to === C)).toBe(true);
    release(); await first;
    expect(w.takeOvers).toEqual([B]); expect(w.host).toBe(B);
  });
  it('a frame with a stray field or a bad id is refused by the parser, never acted on', async () => {
    const w = new World(); const b = w.add(B);
    const bad = (body: unknown) => b.onFrame({ group: GROUP_MOVE, header: { kind: 'move.ask', from: Buffer.from(A, 'hex') }, body } as never);
    await expect(bad({ id: 'req00001', chat: CHAT, check: false, role: 'take', ...FULL(), extra: 1 })).rejects.toBeDefined();
    await expect(bad({ id: 'x', chat: CHAT, check: false, role: 'take', ...FULL() })).rejects.toBeDefined();
    await expect(bad({ id: 'req00001', chat: 'bad chat!', check: false, role: 'take', ...FULL() })).rejects.toBeDefined();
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

describe('no "always allow" fact is read or sent any more (owner: "wasted text. literally nobody cares")', () => {
  it('a chat running here is checked with no notes at all, whatever its project settings hold', async () => {
    const w = new World(); const a = w.add(A); w.add(B); w.runs.add(A);
    expect(await settle(a.move(B, CHAT, true))).toEqual({ ok: true, notes: [] });
  });
});

describe('the model the person picked when the target lacked the chat\'s own', () => {
  it('reaches the target\'s check and its start, and is absent (null) when nothing was picked', async () => {
    const seen: Array<string | null> = []; const started: Array<string | null> = [];
    const w = new World(); const a = w.add(A);
    w.add(B, { precheck: async (_c, _p, m) => { seen.push(m); return null; }, startHere: async (_c, _p, m) => { started.push(m); } });
    expect(await settle(a.move(B, CHAT, false, { model: 'sonnet' }))).toMatchObject({ ok: true });
    expect(seen).toEqual(['sonnet']); expect(started).toEqual(['sonnet']);
    w.host = A;
    expect(await settle(a.move(B, CHAT))).toMatchObject({ ok: true });
    expect(seen).toEqual(['sonnet', null]); expect(started).toEqual(['sonnet', null]);
  });
  it('a target that still lacks it refuses by name and the chat stays where it was', async () => {
    const w = new World(); const a = w.add(A); w.add(B, { precheck: async (_c, _p, m) => (m === 'fable' ? null : 'model-missing') });
    expect(await settle(a.move(B, CHAT, false, { model: 'opus[1m]' }))).toMatchObject({ ok: false, reason: 'model-missing' });
    expect(w.host).toBe(A);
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
  // (this used to answer "yes": the asker then ended its session and the chat ran nowhere)
  it('a start that fails after the commit answers "cannot start", and the device that had the chat takes it back', async () => {
    const w = new World(); const a = w.add(A); w.add(B, { startHere: async () => { throw new Error('boom'); } }); w.runs.add(A);
    expect(await settle(a.move(B, CHAT))).toMatchObject({ ok: false, reason: 'cannot-start' }); expect(w.host).toBe(A);
  });
});

describe('moving a chat safely: the hold comes first, holds have owners, a slow target is cancelled, a replay cannot take a chat back', () => {
  it('H3: the hold is already there when the reply is looked for (a reply cannot start in between)', async () => {
    const w = new World(); const a = w.add(A, { replyRunning: () => { seen.push(a.sendHeld(CHAT)); return false; } }); w.add(B); w.runs.add(A);
    const seen: Array<string | null> = [];
    await settle(a.move(B, CHAT, true));
    expect(seen).toEqual(['Desktop']);
  });
  it('H3: a reply found running releases the hold it just took', async () => {
    const w = new World(); const a = w.add(A); w.add(B); w.runs.add(A); w.replying.add(A);
    expect(await settle(a.move(B, CHAT))).toMatchObject({ ok: false, reason: 'reply-running' });
    expect(a.sendHeld(CHAT)).toBeNull();
  });
  it('H3: on the running THIRD device the hold is taken before the reply is looked for', async () => {
    const w = new World(); w.host = C; const a = w.add(A); w.add(B); let during: string | null = 'unset';
    const c = w.add(C, { replyRunning: () => { during = c.sendHeld(CHAT); return false; } }); w.runs.add(C);
    await settle(a.move(B, CHAT, true));
    expect(during).toBe('another device');
  });
  it('H3: a control log that cannot be read is a refusal ("error"), never a silent skip: nothing is held, nothing taken', async () => {
    const w = new World(); const a = w.add(A, {}); w.add(B);
    const broken = new ChatMover({ self: A, port: { ...({} as MoveTargetPort), runsHere: () => true, replyRunning: () => false, messageWaiting: () => false, providerOf: () => null } as MoveTargetPort, isMember: () => true, setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; }, hostOf: async () => { throw new Error('unreadable'); }, link: { sendLive: () => true } });
    expect(await settle(broken.move(B, CHAT))).toEqual({ ok: false, reason: 'error', notes: [] });
    expect(broken.sendHeld(CHAT)).toBeNull(); expect(w.takeOvers).toEqual([]); void a;
  });
  it('a send taken but not yet recorded, and a message waiting behind a card, both block the move (the popup then says which)', async () => {
    const w = new World(); const a = w.add(A); w.add(B); w.runs.add(A);
    w.replying.add(A);                       // the record's "busy" covers a send that is on its way into a turn (session-record busy())
    expect(await settle(a.move(B, CHAT))).toMatchObject({ ok: false, reason: 'reply-running' });
    w.replying.delete(A); w.waiting.add(A);
    expect(await settle(a.move(B, CHAT))).toMatchObject({ ok: false, reason: 'message-waiting' });
    expect(w.host).toBe(A); expect(a.sendHeld(CHAT)).toBeNull();
  });
  it('M1: a second asker is refused busy while another move holds the chat, and the hold goes when its own asker lets go', async () => {
    const w = new World(); w.host = C; const x = w.add(A); const y = w.add(B); const c = w.add(C); w.runs.add(C);
    const ppx = x.prepare(CHAT, B, false); await vi.advanceTimersByTimeAsync(100); const px = await ppx;
    const ppy = y.prepare(CHAT, A, false); await vi.advanceTimersByTimeAsync(100); const py = await ppy;
    expect(py.refused).toMatchObject({ ok: false, reason: 'busy' }); expect(py.held).toBeNull();
    expect(c.sendHeld(CHAT)).not.toBeNull();
    x.letGo(CHAT, px.held); await vi.advanceTimersByTimeAsync(100);
    expect(c.sendHeld(CHAT)).toBeNull();
  });
  it('two devices both waiting for a running reply: when it ends, exactly one gets the chat and the other is refused busy', async () => {
    const w = new World(); w.host = C; const x = w.add(A); const y = w.add(B); const c = w.add(C); w.runs.add(C); w.replying.add(C);
    const both = async () => { const px = x.prepare(CHAT, A, false); const py = y.prepare(CHAT, B, false); await vi.advanceTimersByTimeAsync(100); return [await px, await py]; };
    // while the reply runs, both are told to wait and nobody holds anything
    const waiting = await both();
    expect(waiting.map((r) => r.refused)).toEqual([expect.objectContaining({ reason: 'reply-running' }), expect.objectContaining({ reason: 'reply-running' })]);
    expect(waiting.every((r) => r.held === null)).toBe(true); expect(c.sendHeld(CHAT)).toBeNull();
    // the reply ends and both try again in the same moment
    w.replying.delete(C);
    const next = await both();
    expect(next.filter((r) => r.held !== null), 'exactly one is let through').toHaveLength(1);
    expect(next.filter((r) => r.refused && !r.refused.ok && r.refused.reason === 'busy'), 'the other is refused busy').toHaveLength(1);
    void c;
  });
  it('M1: a move and a hand-over on one chat keep separate holds', () => {
    const w = new World(); const a = w.add(A);
    a.holdSends(CHAT, 20_000, 'Desktop', 'req1'); a.holdSends(CHAT, 20_000, 'Desktop', 'handover');
    a.releaseHold(CHAT, 'req1'); expect(a.sendHeld(CHAT)).toBe('Desktop');
    a.releaseHold(CHAT, 'handover'); expect(a.sendHeld(CHAT)).toBeNull();
  });
  it('M2: a slow target that is still committing when the asker gives up: the cancel is refused (past the point of no return), the hold is KEPT, and the late "yes" is reported as the true outcome', async () => {
    const w = new World(); const a = w.add(A); w.add(B); w.runs.add(A);
    let finish!: () => void; let heldAtCancel: string | null = null;
    w.take[B] = () => new Promise((res) => { finish = () => { w.host = B; res({ ok: true }); }; });
    const p = a.move(B, CHAT);
    await vi.advanceTimersByTimeAsync(12_000);                       // 3 tries of 1 s, then the cancel (refused), now in limbo
    heldAtCancel = a.sendHeld(CHAT);
    finish();
    expect(await settle(p)).toMatchObject({ ok: true });
    expect(heldAtCancel).toBe('Desktop'); expect(w.host).toBe(B); expect(a.sendHeld(CHAT)).toBeNull();
  });
  it('M2: a target that has not committed yet acknowledges the cancel and then never commits: the outcome is "no answer" and nothing moved', async () => {
    const w = new World(); const a = w.add(A); w.runs.add(A);
    let release!: () => void;
    w.add(B, { precheck: () => new Promise((res) => { release = () => res(null); }) });
    const p = a.move(B, CHAT);
    await vi.advanceTimersByTimeAsync(12_000);                       // the cancel is made while precheck is still waiting
    release(); const r = await settle(p);
    expect(r).toMatchObject({ ok: false, reason: 'no-answer' });
    expect(w.takeOvers).toEqual([]); expect(w.host).toBe(A); expect(a.sendHeld(CHAT)).toBeNull();
  });
  it('M6: a replayed ask, after the target restarted and the chat moved on, is refused "stale" and takes nothing back', async () => {
    const w = new World(); w.host = C;                                // the chat has moved on to C
    const b = w.add(B);                                               // B restarted: no memory of the old request
    await b.serve(A, { id: 'old00001', chat: CHAT, check: false, role: 'take', from: A, at: Date.now(), prov: '-', ref: '-' });
    expect(w.takeOvers).toEqual([]); expect(w.host).toBe(C);
  });
  it('M6: a request older than the bound is refused even when the chat has not moved', async () => {
    const w = new World(); const b = w.add(B);
    await b.serve(A, { id: 'old00002', chat: CHAT, check: false, role: 'take', from: A, at: Date.now() - 5 * 60_000, prov: '-', ref: '-' });
    expect(w.takeOvers).toEqual([]);
  });
  it('M6: a replay for a chat this device already runs is answered ok and does nothing', async () => {
    const w = new World(); w.host = B; const b = w.add(B);
    await b.serve(A, { id: 'old00003', chat: CHAT, check: false, role: 'take', from: A, at: Date.now(), prov: '-', ref: '-' });
    expect(w.takeOvers).toEqual([]); expect(w.sent.filter((s) => s.kind === 'move.answer')).toHaveLength(1);
  });
  it('M5: the provider the chat runs on travels with the ask and reaches the target\'s check and its start', async () => {
    const w = new World(); const a = w.add(A); w.runs.add(A); w.prov.set(A, 'openrouter');
    let preProv: string | null = 'unset'; let startProv: string | null = 'unset';
    w.add(B, { precheck: async (_c, p) => { preProv = p; return null; }, startHere: async (_c, p) => { startProv = p; } });
    await settle(a.move(B, CHAT));
    expect(preProv).toBe('openrouter'); expect(startProv).toBe('openrouter');
  });
  it('a switch that waits for a running reply leaves one quiet line (not one a try), never chat text', async () => {
    const w = new World(); w.host = C; const a = w.add(A); w.add(C); w.runs.add(C); w.replying.add(C);
    const waits = (): number => w.logs.filter((l) => l.startsWith('move-waits-for-reply')).length;
    await settle(a.prepare(CHAT, A, false)); const afterOne = waits();
    expect(afterOne).toBeGreaterThan(0); expect(w.logs.some((l) => l.includes('"reason":"reply-running"'))).toBe(true);
    for (let i = 0; i < 3; i++) await settle(a.prepare(CHAT, A, false));
    expect(waits(), 'four tries write at most one line per device, not one a try').toBeLessThanOrEqual(2);
  });
});
