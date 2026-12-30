// "Run it there": moving a chat to another device. The engine's promise: after any move, or any failure at any step, the chat is on EXACTLY ONE device,
// and no program starts on the new one before the old one's has closed. A tiny pretend world stands in for the control log: `host` is the one device it names,
// and only the running device's hand-over changes it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatMover, GROUP_MOVE, type MoveRefusal, type MoveTargetPort, type MoveWish, type PortAnswer } from '../../src/main/mesh/move-chat';
import type { FinalCopy } from '../../src/main/mesh/host-change';

const A = 'aa'.repeat(16); const B = 'bb'.repeat(16); const C = 'cc'.repeat(16);
const CHAT = 'claude-code:abc';
const fin = (lines: number): FinalCopy => ({ v: 'ab'.repeat(16), lines, hash: 'cd'.repeat(32) });

class World {
  host: string | null = A;
  members = new Set([A, B, C]);
  movers = new Map<string, ChatMover>();
  /** Frames to drop on their way (to test a lost answer). */
  drop: Array<(kind: string, to: string) => boolean> = [];
  runs = new Set<string>([A]); replying = new Set<string>(); waiting = new Set<string>();
  /** Lines in the chat on the running device; closing its program writes two more. */
  lines = 10;
  /** What happened, in order. */
  events: string[] = [];
  ready: Record<string, (fin: FinalCopy | null, wish: MoveWish) => Promise<MoveRefusal | null>> = {};
  yours: Record<string, PortAnswer> = {};
  wishes: MoveWish[] = [];
  readonly logs: string[] = [];
  add(me: string, mutate: Partial<MoveTargetPort> = {}): ChatMover {
    const port: MoveTargetPort = {
      hostNow: async () => this.host,
      runsHere: () => this.runs.has(me), startUnderWay: () => false, replyRunning: () => this.replying.has(me), messageWaiting: () => this.waiting.has(me),
      providerOf: () => null, modeOf: () => 'auto',
      finalOf: async () => fin(this.lines),
      endSession: async () => { this.events.push(`${me === A ? 'A' : 'other'} closed`); this.runs.delete(me); this.lines += 2; return { windowId: 1, sessionId: 'old' }; },
      handOver: async (_c, to, f, mode) => { this.events.push(`hand-over at ${f.lines} mode ${mode}`); this.host = to; return 'e'.repeat(64); },
      reopen: async () => { this.events.push('reopened'); this.runs.add(me); },
      gone: () => { this.events.push('gone'); },
      ready: async (_c, f, wish) => { this.events.push(`ready ${f?.lines ?? '-'}`); this.wishes.push(wish); return this.ready[me] ? this.ready[me](f, wish) : null; },
      yours: async (_c, _e, _from, wish) => { const r = this.yours[me] ?? { ok: true as const }; if (r.ok && wish.start) { this.events.push('started'); this.runs.add(me); } return r; },
      take: async () => { this.events.push('taken'); this.host = me; return { ok: true }; },
      ...mutate,
    };
    const m = new ChatMover({
      self: me, port, nameOf: (h) => ({ [A]: 'Laptop', [B]: 'Desktop', [C]: 'Phone' } as Record<string, string>)[h] ?? null, isMember: (h) => this.members.has(h) && this.members.has(me), waitMs: 1000, tries: 3,
      log: (e, f) => { this.logs.push(`${e} ${JSON.stringify(f ?? {})}`); },
      setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; },
      link: { sendLive: ({ kind, body, to }) => {
        const dest = (to as Buffer).toString('hex');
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
const settle = async <T>(p: Promise<T>, ms = 40_000): Promise<T> => { const r = p.catch((e) => e); await vi.advanceTimersByTimeAsync(ms); return r; };
const two = (): { w: World; a: ChatMover; b: ChatMover } => { const w = new World(); return { w, a: w.add(A), b: w.add(B) }; };

describe('moving a chat to another device', () => {
  it('a question that gets no answer is written down on both devices, so the two logs say which side lost it', async () => {
    const { w, a } = two();
    let dropped = false;
    w.drop.push((kind) => { if (kind !== 'move.answer' || dropped) return false; dropped = true; return true; });
    expect(await settle(a.move(B, CHAT))).toEqual({ ok: true });
    const lines = w.logs.map((l) => l.split(' ')[0]);
    expect(lines).toEqual(expect.arrayContaining(['move-ask-unanswered', 'move-ask-answered-late', 'move-ask-heard', 'move-ask-answer']));
    expect(w.logs.find((l) => l.startsWith('move-ask-unanswered'))).toContain('"role":"ready","ms":1000,"unanswered":1');
    expect(w.logs.some((l) => l.startsWith('move-ask-heard') && l.includes('"state":"answered"'))).toBe(true);
  });
  it('closes the program, reads to the end, asks again for those lines, writes the hand-over and only then starts the new one', async () => {
    const { w, a } = two();
    expect(await settle(a.move(B, CHAT))).toEqual({ ok: true });
    expect(w.events).toEqual(['ready 10', 'A closed', 'ready 12', 'hand-over at 12 mode auto', 'gone', 'started']);
    expect(w.host).toBe(B);
  });
  it('an answer that comes between two asks is taken when it comes', async () => {
    const w = new World(); const a = w.add(A); w.add(B, { yours: () => new Promise((done) => setTimeout(() => done({ ok: true }), 1_400)) });
    let at: number | null = null; const from = Date.now();
    void a.move(B, CHAT).then(() => { at = Date.now() - from; });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(at).toBe(1_400);
  });
  it('asked by the device it is going to, the running device does the giving', async () => {
    const { w, b } = two();
    expect(await settle(b.move(B, CHAT))).toEqual({ ok: true });
    expect(w.host).toBe(B); expect(w.events.indexOf('A closed')).toBeLessThan(w.events.indexOf('started'));
  });
  it('asked early, the running device is not asked a second time before the move', async () => {
    const { w, b } = two();
    const ahead = b.askAhead(B, CHAT);
    await settle(ahead);
    expect(w.events).toEqual(['ready -']);
    expect(await settle(b.move(B, CHAT, false, { ahead }))).toEqual({ ok: true });
    expect(w.events.filter((e) => e === 'ready -')).toHaveLength(1);
  });
  it('a yes that was fetched too long ago is asked for again, not refused as out of date', async () => {
    const { w, b } = two();
    const ahead = b.askAhead(B, CHAT);
    await settle(ahead, 130_000);
    expect(await settle(b.move(B, CHAT, false, { ahead }))).toEqual({ ok: true });
    expect(w.host).toBe(B);
  });
  it('two devices press "bring it here": the one whose move comes second hears it from the computer that had the chat, and starts nothing', async () => {
    const sentOn: string[][] = []; const held: string[] = [];
    const w = new World(); w.add(A, { pauseWaiting: async () => { held.push('m1'); return ['m1']; }, resumeWaiting: async (_c, ids) => { sentOn.push(ids); } }); const b = w.add(B); const c = w.add(C);
    w.waiting.add(A);
    await b.pressedOn(CHAT, 'press-b'); await c.pressedOn(CHAT, 'press-c');
    w.waiting.clear();
    expect(await settle(b.move(B, CHAT, false, { press: 'press-b' }))).toEqual({ ok: true });
    expect(await settle(c.move(C, CHAT, false, { press: 'press-c' }))).toEqual({ ok: false, reason: 'stale' });
    expect(w.host).toBe(B);
    expect(w.events.filter((e) => e === 'started')).toHaveLength(1);
    expect(w.runs.has(C)).toBe(false);
    expect(sentOn, 'what was held for the winner went with the chat: the loser does not have it sent on the old computer').toEqual([]);
  });
  it('the computer that had the chat at the press cannot be reached afterwards: the move goes to whoever has it now, as before', async () => {
    const w = new World(); w.add(A); w.add(B); const c = w.add(C);
    await c.pressedOn(CHAT, 'press-c');
    w.host = B; w.runs = new Set([B]); w.movers.delete(A);
    expect(await settle(c.move(C, CHAT, false, { press: 'press-c' }))).toEqual({ ok: true });
    expect(w.host).toBe(C);
  });
  it('who had the chat is not known at the press: the move goes to whoever has it now, as before', async () => {
    const w = new World(); w.add(A); w.add(B); const c = w.add(C);
    w.host = 'pending';
    await c.pressedOn(CHAT, 'press-c');
    w.host = B; w.runs = new Set([B]);
    expect(await settle(c.move(C, CHAT, false, { press: 'press-c' }))).toEqual({ ok: true });
    expect(w.host).toBe(C);
  });
  // The computer that has the chat presses "Move to" while it is already giving the chat to another: it answers for this chat once the first move has ended
  const whileGiving = async (first: 'goes through' | 'fails', secondBy: 'the holder' | 'another', meanwhile: (w: World, c: ChatMover) => Promise<void> = async () => undefined, holdMs = 30_000) => {
    const w = new World(); const a = w.add(A); const b = w.add(B); const c = w.add(C);
    let end = (): void => {}; const held = new Promise<void>((done) => { end = done; });
    // (the question with the chat's lines in it: the earlier one only asks whether it could)
    w.ready[B] = async (f) => { if (!f) return null; await held; return first === 'fails' ? 'project-missing' : null; };
    const one = b.move(B, CHAT, false, { press: 'press-b' });
    await vi.advanceTimersByTimeAsync(100);
    let second: unknown;
    void (secondBy === 'the holder' ? a.move(C, CHAT, false, { press: 'press-c' }) : c.move(C, CHAT, false, { press: 'press-c' })).then((r) => { second = r; });
    await vi.advanceTimersByTimeAsync(holdMs);
    expect(second, 'no answer yet: who gets the chat is not decided').toBeUndefined();
    await meanwhile(w, c);
    end();
    const won = await settle(one);
    await vi.advanceTimersByTimeAsync(10_000);
    return { w, won, second };
  };
  for (const by of ['the holder', 'another'] as const) {
    it(`a second press (by ${by}) during a move that takes long: told it moved, once the move has ended, and the chat is given once`, async () => {
      const { w, won, second } = await whileGiving('goes through', by);
      expect(won).toEqual({ ok: true });
      expect(second).toEqual({ ok: false, reason: 'stale' });
      expect(w.host).toBe(B);
      expect(w.events.filter((e) => e.startsWith('hand-over'))).toHaveLength(1);
    });
    it(`a second press (by ${by}) during a move that then fails still gets the chat`, async () => {
      const { w, won, second } = await whileGiving('fails', by);
      expect(won).toMatchObject({ ok: false, reason: 'project-missing' });
      expect(second).toEqual({ ok: true });
      expect(w.host).toBe(C);
    });
    it(`a second press (by ${by}) cancelled while it waits takes nothing after the first move fails`, async () => {
      const { w, second } = await whileGiving('fails', by, async (w2) => { const by2 = w2.movers.get(by === 'the holder' ? A : C)!; await settle(by2.cancel(C, CHAT, 'press-c'), 1_000); });
      expect(second).toEqual({ ok: false, reason: 'cancelled' });
      expect(w.host).toBe(A);
      expect(w.events.filter((e) => e.startsWith('hand-over'))).toEqual([]);
    });
  }
  it('three presses for three destinations at once: one gets the chat, the other two are each told it moved, and it is handed over once', async () => {
    const D = 'dd'.repeat(16);
    const w = new World(); w.members.add(D); const a = w.add(A); const b = w.add(B); const c = w.add(C); w.add(D);
    await Promise.all([a.pressedOn(CHAT, 'press-a'), b.pressedOn(CHAT, 'press-b'), c.pressedOn(CHAT, 'press-c')]);
    const all = await settle(Promise.all([b.move(B, CHAT, false, { press: 'press-b' }), c.move(C, CHAT, false, { press: 'press-c' }), a.move(D, CHAT, false, { press: 'press-a' })]));
    expect(all.filter((r: { ok: boolean }) => r.ok)).toHaveLength(1);
    expect(all.filter((r: { ok: boolean }) => !r.ok)).toEqual([{ ok: false, reason: 'stale' }, { ok: false, reason: 'stale' }]);
    expect(w.events.filter((e) => e.startsWith('hand-over'))).toHaveLength(1);
    expect(w.events.filter((e) => e === 'started')).toHaveLength(1);
  });
  it('a second device that disappears while it waits is not given the chat after the first move fails', async () => {
    const { w } = await whileGiving('fails', 'another', async (w2) => { w2.movers.delete(C); });
    expect(w.host).toBe(A);
    expect(w.events.filter((e) => e.startsWith('hand-over'))).toEqual([]);
  });
  it('asked by a third device', async () => {
    const { w } = two(); const c = w.add(C);
    expect(await settle(c.move(B, CHAT))).toEqual({ ok: true });
    expect(w.host).toBe(B);
  });
  it('a refusal by name closes nothing and writes nothing', async () => {
    const { w, a } = two(); w.ready[B] = async () => 'project-missing';
    expect(await settle(a.move(B, CHAT))).toEqual({ ok: false, reason: 'project-missing' });
    expect(w.events).toEqual(['ready 10']); expect(w.host).toBe(A);
  });
  it('a question about copying the project goes straight to the target: answered with its words, and nothing is held, closed or moved', async () => {
    const w = new World(); const a = w.add(A); w.add(B, { offer: async () => '{"ok":true}' }); w.ready[B] = async () => 'project-missing'; w.replying.add(A);
    expect(await settle(a.askCopy(B, CHAT, 'facts'))).toEqual({ ok: false, reason: 'project-missing', detail: '{"ok":true}' });
    expect(w.wishes.at(-1)).toMatchObject({ copy: 'facts' }); expect(w.events).toEqual(['ready -']); expect(w.host).toBe(A);
  });
  it('lines that have not arrived yet: nothing is claimed, and the program stays open', async () => {
    const { w, a } = two(); w.ready[B] = async () => 'chat-arriving';
    expect(await settle(a.move(B, CHAT))).toEqual({ ok: false, reason: 'chat-arriving' });
    expect(w.runs.has(A)).toBe(true); expect(w.host).toBe(A);
  });
  it('a no after the program closed opens it again where it was', async () => {
    const { w, a } = two(); let asked = 0; w.ready[B] = async () => (asked++ ? 'chat-arriving' : null);
    expect(await settle(a.move(B, CHAT))).toEqual({ ok: false, reason: 'chat-arriving' });
    expect(w.events).toEqual(['ready 10', 'A closed', 'ready 12', 'reopened']); expect(w.host).toBe(A);
  });
  it('a program that will not close keeps the chat: nothing is given away', async () => {
    const w = new World(); const a = w.add(A, { endSession: async () => { throw new Error('stuck'); } }); w.add(B);
    expect(await settle(a.move(B, CHAT))).toEqual({ ok: false, reason: 'error' });
    expect(w.events).toEqual(['ready 10']); expect(w.host).toBe(A);
  });
  it('a program that survives the first ask is forced, and the move goes on', async () => {
    let asked = 0;
    const w = new World(); const a = w.add(A, { endSession: async () => { if (asked++ < 1) throw new Error('the session would not end'); w.runs.delete(A); w.events.push('A closed'); return { windowId: 1, sessionId: 'old' }; } }); w.add(B);
    expect(await settle(a.move(B, CHAT))).toEqual({ ok: true });
    expect(w.host).toBe(B); expect(w.events.indexOf('A closed')).toBeLessThan(w.events.indexOf('hand-over at 10 mode auto'));
  });
  it('a program that will not end even forced: nothing is given or reopened, it is asked again and again, and only once gone is the chat opened here again', async () => {
    let gone = false;
    const w = new World(); const a = w.add(A, { endSession: async () => { if (!gone) throw new Error('the session would not end'); w.runs.delete(A); return { windowId: 1, sessionId: 'old' }; } }); w.add(B);
    expect(await settle(a.move(B, CHAT), 1_000)).toEqual({ ok: false, reason: 'error' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(a.sendHeld(CHAT), 'no message goes into it meanwhile').toBe('');
    expect(w.events).toEqual(['ready 10']); expect(w.host).toBe(A);
    gone = true; await vi.advanceTimersByTimeAsync(10_000);
    expect(w.events).toEqual(['ready 10', 'reopened']); expect(a.sendHeld(CHAT)).toBeNull();
  });
  it('a start that fails after the hand-over says so with its cause; the chat is the new device\'s and is not taken back', async () => {
    const { w, a } = two(); w.yours[B] = { ok: false, reason: 'cannot-start', detail: 'exited with code 1' };
    expect(await settle(a.move(B, CHAT))).toEqual({ ok: false, reason: 'cannot-start', detail: 'exited with code 1' });
    expect(w.host).toBe(B); expect(w.events).not.toContain('reopened');
  });
  it('the new device silent after the hand-over: the chat has moved, and after asking again it is said that the chat is not started there', async () => {
    const w = new World(); const a = w.add(A); w.add(B, { yours: () => new Promise(() => undefined) });
    expect(await settle(a.move(B, CHAT), 300_000)).toEqual({ ok: false, reason: 'cannot-start' });
    expect(w.host).toBe(B);
  });
  it('a check asks every question, closes and writes nothing', async () => {
    const { w, a, b } = two();
    expect(await settle(a.move(B, CHAT, true))).toEqual({ ok: true });
    expect(await settle(b.move(B, CHAT, true))).toEqual({ ok: true });
    expect(w.events).toEqual(['ready -', 'ready -']); expect(w.host).toBe(A);
  });
  it('a chat no device runs is taken by the target', async () => {
    const { w, a } = two(); w.host = null; w.runs.clear();
    expect(await settle(a.move(B, CHAT))).toEqual({ ok: true });
    expect(w.host).toBe(B);
  });
  it('a running device that does not answer is "no answer", one that is not connected is "offline"', async () => {
    const { w, b } = two(); w.drop.push((kind) => kind === 'move.answer');
    expect(await settle(b.move(B, CHAT))).toEqual({ ok: false, reason: 'no-answer' });
    w.movers.delete(A);
    expect(await settle(b.move(B, CHAT))).toEqual({ ok: false, reason: 'offline' });
  });
  it('a target that does not answer is "no answer", never "only on devices that are off", whoever asked', async () => {
    const { w, a, b } = two(); const c = w.add(C); w.drop.push((kind, to) => kind === 'move.ask' && to === B);
    expect(await settle(a.move(B, CHAT))).toEqual({ ok: false, reason: 'no-answer' });
    expect(await settle(a.move(B, CHAT, true))).toEqual({ ok: false, reason: 'no-answer' });
    expect(await settle(c.move(B, CHAT))).toEqual({ ok: false, reason: 'no-answer' });
    expect(w.host).toBe(A); expect(b).toBeDefined();
  });
  it('a removed device is not served', async () => {
    const { w, b } = two(); w.members.delete(B);
    expect(await settle(b.move(B, CHAT))).toEqual({ ok: false, reason: 'no-answer' });
    expect(w.events).toEqual([]);
  });
  it('a move request with a number this device never gave, or gave long ago, does nothing', async () => {
    const { w, a } = two();
    const ask = { id: 'req00001', chat: CHAT, role: 'give' as const, check: false, to: B, num: 'nevergiven1', prov: '-', mdl: '-', talk: false, start: true };
    await a.serve(B, ask);
    await a.serve(B, { ...ask, id: 'req00002', check: true, num: '-' });
    expect(w.host).toBe(A); expect(w.events).toEqual(['ready -']);
  });
  it('a target that lacks the model says which models it has, to a move and to a check', async () => {
    const rig = new World(); const a = rig.add(A); rig.add(B, { offer: async () => 'the list' });
    rig.ready[B] = async () => 'model-missing';
    for (const check of [true, false]) expect(await settle(a.move(B, CHAT, check))).toEqual({ ok: false, reason: 'model-missing', detail: 'the list' });
    expect(rig.events).not.toContain('A closed');
  });
  it('a repeat of a request gets the same answer and nothing is done twice', async () => {
    const { w, a } = two(); let lost = 0;
    w.drop.push((kind, to) => kind === 'move.answer' && to === C && lost++ === 1);   // the answer to the move itself
    const c = w.add(C);
    expect(await settle(c.move(B, CHAT))).toEqual({ ok: true });
    expect(w.events.filter((e) => e.startsWith('hand-over'))).toHaveLength(1);
    void a;
  });
  it('the model the person picked reaches the target', async () => {
    const { w, a } = two();
    await settle(a.move(B, CHAT, false, { model: 'opus' }));
    expect(w.wishes.every((x) => x.model === 'opus')).toBe(true);
  });
});

describe('nothing is said or written in a chat while it is being given away', () => {
  it('a move waits for the running reply only: what is waiting is held at the press and goes with the chat', async () => {
    const w = new World(); const a = w.add(A, { pauseWaiting: async () => { w.events.push('held'); w.waiting.delete(A); return ['m1']; }, resumeWaiting: async () => { w.events.push('sent on'); } }); w.add(B);
    w.replying.add(A); w.waiting.add(A);
    expect(await settle(a.move(B, CHAT))).toEqual({ ok: false, reason: 'reply-running' });
    expect(w.events).toEqual(['held']);
    w.replying.clear(); w.events.length = 0;
    expect(await settle(a.move(B, CHAT))).toMatchObject({ ok: true });
    expect(w.host).toBe(B);
  });
  it('pressed on another device while a reply runs: the running device holds what is waiting at once', async () => {
    const w = new World(); w.add(A, { pauseWaiting: async () => { w.events.push('held'); return ['m1']; } }); const b = w.add(B);
    w.replying.add(A);
    await settle(b.prepare(B, CHAT, { press: 'press-1' }));
    expect(w.events).toContain('held');
  });
  it('a Cancel, or a move that fails, lets what was held be sent; a move that happens does not', async () => {
    const sentOn: string[][] = [];
    const port = { pauseWaiting: async () => ['m1', 'm2'], resumeWaiting: async (_c: string, ids: string[]) => { sentOn.push(ids); } };
    const w = new World(); const a = w.add(A, port); w.add(B);
    w.replying.add(A);
    await settle(a.move(B, CHAT, false, { press: 'press-1' }));
    await settle(a.cancel(B, CHAT, 'press-1'));
    expect(sentOn).toEqual([['m1', 'm2']]);
    w.replying.clear(); w.ready[B] = async () => 'project-missing';
    await settle(a.move(B, CHAT, false, { press: 'press-2' }));
    expect(sentOn).toHaveLength(2);
    delete w.ready[B];
    expect(await settle(a.move(B, CHAT, false, { press: 'press-3' }))).toMatchObject({ ok: true });
    expect(sentOn).toHaveLength(2);
  });
  it('a reply running, or a message that may have arrived, refuses by name', async () => {
    const { w, a } = two();
    w.replying.add(A); expect(await settle(a.move(B, CHAT))).toEqual({ ok: false, reason: 'reply-running' });
    w.replying.clear(); w.waiting.add(A); expect(await settle(a.move(B, CHAT))).toEqual({ ok: false, reason: 'message-waiting' });
    expect(w.events).toEqual([]); expect(a.sendHeld(CHAT)).toBeNull();
  });
  it('a reply that starts while the target is being asked stops the move before anything is closed', async () => {
    const { w, a } = two(); w.ready[B] = async () => { w.replying.add(A); return null; };
    expect(await settle(a.move(B, CHAT))).toEqual({ ok: false, reason: 'reply-running' });
    expect(w.events).toEqual(['ready 10']);
  });
  it('sends are refused with the target\'s name for as long as the move takes, however long, and then no longer', async () => {
    const { w, a } = two(); let go!: () => void; w.ready[B] = () => new Promise((r) => { go = () => r('project-missing'); });
    const moved = a.move(B, CHAT);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(a.sendHeld(CHAT)).toBe('Desktop');
    go(); await settle(moved);
    expect(a.sendHeld(CHAT)).toBeNull();
  });
  it('two devices asking at once: one gets the chat, the other is refused', async () => {
    const { w, b } = two(); const c = w.add(C);
    const both = [b.move(B, CHAT), c.move(C, CHAT)];
    const got = await settle(Promise.all(both));
    expect(got.filter((r) => r.ok)).toHaveLength(1);
    expect(w.events.filter((e) => e.startsWith('hand-over'))).toHaveLength(1);
  });
});
