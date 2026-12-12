import { describe, it, expect, vi } from 'vitest';
import { CLAUDE_CONTROL_PLUGIN_SOURCE } from '../src/main/claude-control-plugin';

// What Claude Code 2.1.322's box shows for text over 10,000 characters (test-conpty/probe-composer-long.mjs).
function shortenLikeClaudeCode(text: string, n: number, always = false) {
  if (text.length <= 10_000 && !always) return text;
  const middle = text.slice(500, -500); const breaks = (middle.match(/\r\n|\r|\n/g) || []).length;
  return text.slice(0, 500) + `[...Truncated text #${n} +${breaks} lines...]` + text.slice(-500);
}
const longText = (lines: number) => Array.from({ length: lines }, (_, i) => `report line ${i} `.padEnd(60, '.')).join('\n');

function harness(durable = new Map<string, any>()) {
  const hooks = new Map<string, Function[]>(); const scheduled: (() => unknown)[] = []; const events: any[] = [];
  let box = ''; let value: any; let version = 0; let command: any = { kind: 'idle' }; let finishFence!: () => void;
  const $: any = {
    env: { get: async (key: string) => key.endsWith('URL') ? 'http://127.0.0.1:1234' : 'token' },
    clock: { now: async () => 1000, after: (_: number, fn: () => unknown) => scheduled.push(fn) },
    session: { id: async () => 'conversation', model: async () => 'haiku' },
    store: { get: async (key: string) => durable.get(key), set: vi.fn(async (key: string, data: any) => { durable.set(key, structuredClone(data)); }), delete: vi.fn(async (key: string) => { durable.delete(key); }) },
    state: { get: async () => ({ value, version }), set: vi.fn(async (_: any, v: any, options?: any) => { if (options && options.ifVersion !== version) return { isSet: false, version }; value = v; return { isSet: true, version: ++version }; }) },
    prompt: { read: async () => ({ text: box, cursor: box.length }), fill: vi.fn(async ({ text }: any) => { box = text; return { isFilled: true }; }) },
    http: { fetch: vi.fn(async (url: string, init: any) => {
      const body = JSON.parse(init.body); let answer: any = {};
      if (url.endsWith('/hello')) answer = { queueEnabled: true };
      else if (url.endsWith('/queue-poll')) { answer = command; command = { kind: 'idle' }; }
      else if (url.endsWith('/poll')) return new Promise(() => {});
      else if (url.endsWith('/queue-offer')) { events.push({ ...body.offer, kind: 'offer' }); await new Promise<void>(r => { finishFence = r; }); }
      else if (url.endsWith('/queue-event')) events.push(body.event);
      return { ok: true, status: 200, text: JSON.stringify(answer) };
    }) },
  };
  const register = new Function(CLAUDE_CONTROL_PLUGIN_SOURCE.replace('export function register', 'function register') + ';return register')();
  register((event: string, fn: Function) => { hooks.set(event, [...(hooks.get(event) ?? []), fn]); return { catch() {} }; });
  const emit = (name: string, e: any, bottom: any = async (v: any) => v, signal = new AbortController().signal) => {
    const handlers = hooks.get(name) ?? [];
    const call = (at: number, input: any): any => { if (at === handlers.length) return bottom(input); const next: any = (v: any) => call(at + 1, v); next.signal = signal; return handlers[at]($, input, next); };
    return call(0, e);
  };
  async function start() { await emit('session.start', {}); await scheduled.shift()!(); }
  async function arm(text = 'wire\né') {
    await start();
    // The deferred idle offer is not run: create one real batch fence instead.
    await emit('turn.start', { turnId: 'turn' });
    const pending = emit('classic.PostToolBatch', {}); await vi.waitFor(() => expect(events.some(e => e.kind === 'offer')).toBe(true));
    const offered = events.find(e => e.kind === 'offer');
    const lease = { attemptId: 'attempt', incarnation: value?.incarnation ?? '', conversationId: 'conversation', turnId: 'turn', boundaryId: offered.boundaryId, boundarySeq: offered.boundarySeq, wireHash: 'a'.repeat(64), expiresAt: 5000, wireText: text };
    // Real module incarnation is stamped in its offer id.
    lease.incarnation = offered.boundaryId.slice(0, offered.boundaryId.lastIndexOf(':'));
    command = { kind: 'stage', lease };
    const poll = scheduled.find(fn => String(fn).includes('queuePoll'))!; await poll();
    return { pending, lease };
  }
  return { $, events, emit, arm, scheduled, release: () => finishFence(), pollCommand: async (op: any) => { await vi.waitFor(() => expect(scheduled.some(fn => String(fn).includes('queuePoll'))).toBe(true)); command = op; await scheduled.find(fn => String(fn).includes('queuePoll'))!(); }, stateValue: () => value, box: () => box, setBox: (s: string) => { box = s; }, revokeState: () => { value = { ...value, state: 'revoked' }; version++; } };
}
describe('the helper inside Claude Code stages, admits and takes back a queued message', () => {
  const dropper = (re: RegExp) => (h: ReturnType<typeof harness>) => h.$.prompt.fill.mockImplementation(async ({ text }: any) => { h.setBox(text.replace(re, '')); return { isFilled: true }; });
  const shorten = (h: ReturnType<typeof harness>, n = 1) => h.$.prompt.fill.mockImplementation(async ({ text }: any) => { h.setBox(text === '' ? '' : shortenLikeClaudeCode(text, n)); return { isFilled: true }; });
  const submit = (h: ReturnType<typeof harness>, text: string, next: any = vi.fn(async (e: any) => e)) => h.emit('prompt.submit', { text, turnId: 'turn' }, next);
  const lastEvent = (h: ReturnType<typeof harness>) => h.events.at(-1);
  const answerFetch = (h: ReturnType<typeof harness>, fn: (b: any, original: any, url: string, init: any) => any) => { const original = h.$.http.fetch.getMockImplementation()!; h.$.http.fetch.mockImplementation(async (url: string, init: any) => fn(JSON.parse(init.body), original, url, init) ?? original(url, init)); };

  it('delivers the exact words even when Claude Code\'s box drops invisible characters, and takes back only its own changed text', async () => {
    const h = harness(); dropper(/[​⁠]/g)(h); const wire = 'hello​ world⁠'; const { pending, lease } = await h.arm(wire);
    expect(h.events).toContainEqual(expect.objectContaining({ kind: 'staged', attemptId: lease.attemptId }));
    expect(await submit(h, wire.replace(/[​⁠]/g, ''))).toMatchObject({ text: wire }); // Enter submits what the box holds; the staged bytes are restored
    h.release(); await pending;
    const r = harness(); dropper(/​/g)(r); const second = await r.arm('take​ back'); r.revokeState(); await r.pollCommand({ kind: 'revoke', lease: second.lease });
    expect(r.box()).toBe(''); expect(lastEvent(r)).toMatchObject({ kind: 'revoked', composerSafe: true }); r.release(); await second.pending;
    const x = harness(); x.$.prompt.fill.mockImplementation(async ({ text }: any) => { x.setBox(text + ' extra'); return { isFilled: true }; }); // more than the dropped characters: not ours
    const third = await x.arm('mine');
    expect(x.events.some(e => e.kind === 'staged')).toBe(false); expect(lastEvent(x)).toMatchObject({ kind: 'revoked', attemptId: third.lease.attemptId, composerSafe: false }); expect(x.box()).toBe('mine extra'); x.release(); await third.pending;
  });

  it('says the box is busy instead of offering, and backs out unsent when text appears before staging', async () => {
    const h = harness(); h.setBox('typed by the person'); const { pending, lease } = await h.arm('queued');
    expect(h.events.find(e => e.kind === 'offer')).toMatchObject({ composerBusy: true });
    expect(h.$.prompt.fill).not.toHaveBeenCalled(); expect(h.box()).toBe('typed by the person');
    expect(lastEvent(h)).toMatchObject({ kind: 'revoked', attemptId: lease.attemptId, beforeAdmission: true, composerSafe: true, detail: 'box-not-empty' }); h.release(); await pending;
    const expired = harness(); expired.$.clock.now = async () => 5001; const e = await expired.arm('hi'); // a lease that ran out before it was ever staged
    expect(expired.$.prompt.fill).not.toHaveBeenCalled(); expect(expired.events).toContainEqual(expect.objectContaining({ kind: 'revoked', beforeAdmission: true, composerSafe: true })); expired.release(); await e.pending;
    const human = harness(); human.$.clock.now = async () => 5001; human.setBox('human draft'); const d = await human.arm('hi'); // a person's draft is never cleared
    expect(human.events).toContainEqual(expect.objectContaining({ kind: 'revoked', beforeAdmission: true, composerSafe: false })); expect(human.box()).toBe('human draft'); expect(human.$.prompt.fill).not.toHaveBeenCalled(); human.release(); await d.pending;
    const acc = harness(); const a = await acc.arm('hi'); await submit(acc, 'hi'); acc.release(); await a.pending; // a late stage cannot downgrade accepted evidence
    await acc.pollCommand({ kind: 'stage', lease: a.lease });
    expect(acc.stateValue().state).toBe('accepted'); expect(lastEvent(acc)).toMatchObject({ kind: 'accepted', attemptId: a.lease.attemptId }); expect(acc.$.prompt.fill).toHaveBeenCalledTimes(1);
  });

  it('abandons its own staging, ignores a late stage, keeps a changed human draft, and lets new typing through', async () => {
    for (const draft of ['', 'human draft']) {
      const h = harness(); const { pending, lease } = await h.arm('discard me'); if (draft) h.setBox(draft);
      await h.pollCommand({ kind: 'abandon', attempt: lease }); expect(lastEvent(h)).toMatchObject({ kind: 'abandoned', attemptId: lease.attemptId }); expect(h.box()).toBe(draft);
      const fills = h.$.prompt.fill.mock.calls.length; await h.pollCommand({ kind: 'stage', lease }); expect(h.$.prompt.fill).toHaveBeenCalledTimes(fills);
      const next = vi.fn(async (e: any) => e); await h.emit('prompt.submit', { text: 'new message', turnId: 'turn' }, next); expect(next).toHaveBeenCalledTimes(1); // no longer owned by the queue
      h.release(); await pending;
    }
    const h = harness(); const { pending, lease } = await h.arm('old attempt'); let resume!: () => void; const gate = new Promise<void>(r => { resume = r; });
    answerFetch(h, async (b, original, url, init) => { const r = await original(url, init); if (b.event?.kind === 'admitted') await gate; return r; });
    const next = vi.fn(async (e: any) => e); const submitting = submit(h, lease.wireText, next);
    await vi.waitFor(() => expect(h.events.some(e => e.kind === 'admitted')).toBe(true)); await h.pollCommand({ kind: 'abandon', attempt: lease }); resume(); // abandoned while its admission was being acknowledged
    expect(await submitting).toHaveProperty('drop'); expect(next).not.toHaveBeenCalled(); await submit(h, 'fresh manual', next); expect(next).toHaveBeenCalledTimes(1); h.release(); await pending;
  });

  it('offers one fence when two idle offers race for the session id, and ignores batches from nested agents', async () => {
    const h = harness(); await h.emit('session.start', {}); await h.scheduled.shift()!();
    const idle = h.scheduled.find(fn => String(fn).includes('queueOffer'))!; let release!: () => void; const held = new Promise<void>(r => { release = r; });
    h.$.session.id = async () => { await held; return 'conversation'; };
    const first = idle(); const second = idle(); release();
    await vi.waitFor(() => expect(h.events.filter(e => e.kind === 'offer').length).toBeGreaterThan(0));
    await Promise.resolve(); await Promise.resolve(); // settle both continuations before asserting the single fence
    expect(h.events.filter(e => e.kind === 'offer')).toHaveLength(1); h.release(); await Promise.all([first, second]);
    const g = harness(); const next = vi.fn(async () => ({})); await g.emit('classic.PostToolBatch', { agent_id: 'worker' }, next); expect(next).toHaveBeenCalledTimes(1); expect(g.events).toEqual([]);
  });

  it('survives a lost receipt: recovers the original row after a module restart without resending or reading the words', async () => {
    const durable = new Map<string, any>(); const h = harness(durable); const { pending, lease } = await h.arm();
    answerFetch(h, b => { if (b.event?.kind === 'transcript') throw Error('lost receipt'); });
    await submit(h, lease.wireText);
    await expect(h.emit('session.append', { uuid: 'actual-row', door: 'delivery', origin: { kind: 'composer' }, message: { name: 'queued_command', content: [{ type: 'text', text: lease.wireText }] } })).rejects.toThrow('lost receipt');
    h.release(); await pending;
    const restored = harness(durable); await restored.emit('session.start', {}); await restored.scheduled.shift()!(); restored.$.session.id = async () => 'different-current-conversation';
    await restored.pollCommand({ kind: 'evidence', attempt: lease });
    expect(restored.events).toContainEqual(expect.objectContaining({ kind: 'recovered', attemptId: lease.attemptId, wireHash: lease.wireHash, uuid: 'actual-row' }));
    expect(restored.$.prompt.fill).not.toHaveBeenCalled(); expect(restored.$.store.set).not.toHaveBeenCalled();
    await restored.pollCommand({ kind: 'evidence', attempt: { ...lease, incarnation: 'wrong-original' } }); // someone else's attempt finds nothing
    expect(lastEvent(restored)).toMatchObject({ kind: 'recovered', attemptId: lease.attemptId }); expect(lastEvent(restored).uuid).toBeUndefined();
  });

  it('admits with a compare-and-swap, and drops or never forwards input that was revoked, expired, changed or whose bookkeeping failed', async () => {
    const h = harness(); const { pending, lease } = await h.arm(); expect(h.box()).toBe(lease.wireText);
    answerFetch(h, b => { if (b.event?.kind === 'accepted') throw Error('receipt lost'); });
    const next = vi.fn(async () => ({ text: lease.wireText, origin: { kind: 'composer' } })); // acceptance receipt lost: still passes on, and records "unknown"
    expect(await submit(h, lease.wireText, next)).toEqual({ text: lease.wireText, origin: { kind: 'composer' } });
    expect(next).toHaveBeenCalledTimes(1); expect(h.events.some(e => e.kind === 'admitted')).toBe(true); expect(h.events.some(e => e.kind === 'unknown')).toBe(true); h.release(); await pending;
    const r = harness(); const rv = await r.arm(); r.revokeState(); const none = vi.fn(async () => ({ text: 'human' })); // revoked: dropped BEFORE next
    expect(await submit(r, rv.lease.wireText, none)).toHaveProperty('drop'); expect(none).not.toHaveBeenCalled();
    r.setBox('new human draft'); expect(await submit(r, 'new human draft', none)).toHaveProperty('drop'); expect(none).not.toHaveBeenCalled(); expect(r.box()).toBe('new human draft'); r.release(); await rv.pending;
    const t = harness(); const tl = await t.arm('  Unicode é🙂 with trailing space  '); const bottom = vi.fn(async (e: any) => ({ text: e.text })); // only the measured trim normalisation is undone
    expect(await submit(t, tl.lease.wireText.trim(), bottom)).toEqual({ text: tl.lease.wireText }); expect(bottom.mock.calls[0][0].text).toBe(tl.lease.wireText); t.release(); await tl.pending;
    const x = harness(); const xl = await x.arm(); x.$.clock.now = async () => xl.lease.expiresAt + 1; const never = vi.fn(); // expired
    expect(await submit(x, xl.lease.wireText, never)).toHaveProperty('drop'); expect(never).not.toHaveBeenCalled(); x.release(); await xl.pending;
    const d = harness(); const dl = await d.arm(); answerFetch(d, async (b, original, url, init) => { const res = await original(url, init); if (b.event?.kind === 'admitted') { d.$.clock.now = async () => dl.lease.expiresAt + 1; d.release(); await dl.pending; } return res; }); // ran out during the admitted acknowledgement
    const never2 = vi.fn(); expect(await submit(d, dl.lease.wireText, never2)).toHaveProperty('drop'); expect(never2).not.toHaveBeenCalled(); expect(d.stateValue().state).toBe('not-invoked');
    const f = harness(); const fl = await f.arm(); answerFetch(f, b => { if (b.event?.kind === 'admitted') throw Error('admitted reply lost'); }); const never3 = vi.fn();
    expect(await submit(f, fl.lease.wireText, never3)).toHaveProperty('drop'); expect(never3).not.toHaveBeenCalled(); expect(f.stateValue().state).toBe('not-invoked');
    await f.pollCommand({ kind: 'revoke', lease: fl.lease }); expect(f.events).toContainEqual(expect.objectContaining({ kind: 'revoked', beforeInvocation: true, composerSafe: true })); f.release(); await fl.pending;
  });

  it('keeps text that Claude Code\'s fill may have entered before throwing', async () => {
    const h = harness(); h.$.prompt.fill.mockImplementationOnce(async ({ text }: any) => { h.setBox(text); throw Error('effect then throw'); });
    const { pending, lease } = await h.arm(); expect(h.box()).toBe(lease.wireText); expect(h.$.prompt.fill).toHaveBeenCalledTimes(1);
    expect(h.events).toContainEqual(expect.objectContaining({ kind: 'revoked', composerSafe: false })); h.release(); await pending;
  });

  it('sends messages over 10,000 characters whose box Claude Code shows shortened, but never takes a box that differs from ours', async () => {
    for (const [name, wire, shown] of [['plain', longText(170), (t: string) => t], ['windows line endings', longText(170).replace(/\n/g, '\r\n'), (t: string) => t.replace(/\r\n?/g, '\n')]] as const) {
      const h = harness(); h.$.prompt.fill.mockImplementation(async ({ text }: any) => { h.setBox(shortenLikeClaudeCode(shown(text), name === 'plain' ? 1 : 2)); return { isFilled: true }; });
      const { pending, lease } = await h.arm(wire); expect(h.box().length).toBeLessThan(1100);
      expect(h.events).toContainEqual(expect.objectContaining({ kind: 'staged', attemptId: lease.attemptId }));
      const next = vi.fn(async (e: any) => e); expect(await submit(h, shown(wire), next)).toMatchObject({ text: wire }); expect(next).toHaveBeenCalledTimes(1); h.release(); await pending; // the exact wire reaches the model
    }
    for (const change of [(s: string) => 'X' + s.slice(1), (s: string) => s.slice(0, -1) + 'X', (s: string) => s.replace(/\+(\d+) lines/, (_, n) => '+' + (Number(n) + 1) + ' lines')]) {
      const h = harness(); h.$.prompt.fill.mockImplementation(async ({ text }: any) => { h.setBox(change(shortenLikeClaudeCode(text, 1))); return { isFilled: true }; });
      const { pending, lease } = await h.arm(longText(170)); expect(h.events.some(e => e.kind === 'staged')).toBe(false);
      expect(lastEvent(h)).toMatchObject({ kind: 'revoked', attemptId: lease.attemptId, composerSafe: false }); expect(h.box()).not.toBe(''); h.release(); await pending;
    }
    const s = harness(); s.$.prompt.fill.mockImplementation(async ({ text }: any) => { s.setBox(shortenLikeClaudeCode(text, 1, true)); return { isFilled: true }; }); // a short message never counts as "shortened"
    const short = await s.arm('z'.repeat(10_000)); expect(s.events.some(e => e.kind === 'staged')).toBe(false); s.release(); await short.pending;
  });

  it('clears its own shortened box when revoked or dismissed, even renumbered, but keeps one the person changed', async () => {
    const h = harness(); shorten(h); const wire = longText(170); const { pending, lease } = await h.arm(wire);
    h.setBox(shortenLikeClaudeCode(wire, 7)); h.revokeState(); await h.pollCommand({ kind: 'revoke', lease });
    expect(h.box()).toBe(''); expect(lastEvent(h)).toMatchObject({ kind: 'revoked', composerSafe: true }); h.release(); await pending;
    for (const changed of [false, true]) {
      const g = harness(); shorten(g); const arm = await g.arm(wire); const left = shortenLikeClaudeCode(wire, 4); g.setBox(changed ? left + ' and more' : left);
      await g.pollCommand({ kind: 'abandon', attempt: arm.lease }); expect(lastEvent(g)).toMatchObject({ kind: 'abandoned', attemptId: arm.lease.attemptId });
      expect(g.box()).toBe(changed ? left + ' and more' : ''); g.release(); await arm.pending; // a leftover copy could be sent a second time by hand
    }
  });
});
