// Compact and Clear in an Antigravity chat: the real manager, host, translator and saved file over the fake agy.
// cmp-all.jsonl and cmp-focus.jsonl are recordings of the real agy 1.5.32 (cmp-focus: cut from a longer run; an earlier, unrelated turn is
// left out). The failure cases use a plain JSON-RPC error or a closed process: no failed compaction has been recorded.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { COMPACT_LIMIT_MS } from '../src/main/agy/host';
import type { AgyReport } from '../src/main/agy/report-channel';
import { AgyStore } from '../src/main/agy/store';
import { buildReseed } from '../src/main/agy/reseed';
import { findChannel } from '../src/main/ipc/channel-table';
import type { TranscriptEvent } from '../src/shared/types';
import { recordedLines } from './helpers/agy-chat';
import { agyRigs, err, opened, out, res, say, update, type AgyRig, type Step } from './helpers/agy-manager-rig';

const { tmp, rig } = agyRigs();
const FOCUS = path.join(__dirname, 'fixtures/agy/cmp-focus.jsonl');
let homes = 0;
const newStore = () => new AgyStore(path.join(tmp, `home-${homes++}`));
const turn = (id: number, sid: string, text: string): Step[] => [out('session/prompt', id), say(sid, text), res(id, { stopReason: 'end_turn' })];
const ended = (r: AgyRig, n: number) => vi.waitFor(() => expect(r.types().filter((t) => t === 'turn-complete')).toHaveLength(n));
const prompts = (r: AgyRig, n = 0) => r.sent(n).filter((m) => m.method === 'session/prompt').map((m) => m.params.prompt[0].text);
const say1 = async (r: AgyRig, text = 'hello') => { const n = r.types().filter((t) => t === 'turn-complete').length; await r.manager.send('c', text); await ended(r, n + 1); };

describe('Compact', () => {
  it('sends agy its own /compact, shows no user line or empty reply, and ends in the one saved "compacted" line', async () => {
    const store = newStore();
    const usage = { inputTokens: 50, outputTokens: 7 };
    const r = rig([[...opened('S'), ...turn(3, 'S', 'hi'), out('session/prompt', 4), res(4, { stopReason: 'end_turn', usage })]], { store });
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    const before = r.events.length;
    expect(await r.manager.compact('c')).toEqual({ ok: true });
    expect(prompts(r)).toEqual(['hello', '/compact']);
    expect(r.compactions).toEqual([{ phase: 'start', id: expect.any(String), startedAt: expect.any(Number) }]); // success needs no "end"
    expect(r.events.slice(before).map((e) => e.type)).toEqual(['compact-summary']);
    const data = r.events.at(-1)!.data as Record<string, any>;
    expect(data.operationId).toBe(r.compactions[0].id);
    expect(data.usage).toMatchObject({ inputTokens: 50, outputTokens: 7 });
    expect(data.contextUsedAfter).toBeUndefined(); // agy never says what is left, so nothing is claimed
    expect(r.states.at(-1)).toBe('idle');
    expect((await store.readEvents(tmp, 'c')).map((e) => e.type)).toEqual(['user-message', 'assistant-text', 'turn-complete', 'compact-summary']);
  });

  it('the recording with instructions: agy\'s short reply is shown and closed, its bill counted once, the marker after it; then a Stop', async () => {
    const r = rig([FOCUS]);
    await r.manager.create('c', { cwd: tmp, modelId: 'gemini-4-hydrogen' });
    await say1(r, 'The codeword is ZEBRA-7. Reply ok.');
    const before = r.events.length;
    expect(await r.manager.compact('c', '  Also record in the summary that the backup word is MANGO-9. ')).toEqual({ ok: true });
    expect(prompts(r).at(-1)).toBe('/compact Also record in the summary that the backup word is MANGO-9.');
    const during = r.events.slice(before);
    expect([...new Set(during.map((e) => e.type))]).toEqual(['assistant-text', 'turn-complete', 'compact-summary']);
    expect(during.filter((e) => (e.data as { usage?: unknown }).usage)).toHaveLength(1);
    await say1(r, 'What is the backup word?');
    expect(r.events.filter((e) => e.type === 'assistant-text').at(-1)!.data.text).toBe('MANGO-9');

    const length = r.events.length;
    const stopped = r.manager.compact('c');
    await vi.waitFor(() => expect(r.sent().filter((m) => m.method === 'session/prompt')).toHaveLength(4));
    expect(r.manager.stop('c')).toBe(true);
    expect(await stopped).toEqual({ ok: false, reason: 'interrupted' });
    expect(r.compactions.at(-1)).toEqual({ phase: 'end', id: r.compactions.at(-2)!.id, outcome: 'cancelled' });
    expect(r.events).toHaveLength(length); // nothing was on screen, so nothing is added
    expect(r.manager.isRunning('c')).toBe(false);
  });

  it('is refused when there is nothing to compact, while a turn runs, and for an unknown chat; agy is told nothing', async () => {
    const r = rig([[...opened('S'), out('session/prompt', 3), say('S', 'working')]]);
    await r.manager.create('c', { cwd: tmp });
    expect(await r.manager.compact('c')).toEqual({ ok: false, reason: 'nothing-to-compact' });
    await r.manager.send('c', 'hello');
    expect(await r.manager.compact('c')).toEqual({ ok: false, reason: 'turn-in-flight' });
    expect(await r.manager.clear('c')).toEqual({ ok: false, reason: 'turn-in-flight' });
    expect(await r.manager.compact('other')).toEqual({ ok: false, reason: 'not-live' });
    expect(await r.manager.clear('other')).toEqual({ ok: false, reason: 'not-live' });
    expect(prompts(r)).toEqual(['hello']);
    expect(r.compactions).toEqual([]); // a refusal never draws, or ends, a card
  });

  it('a message typed meanwhile is refused as "compacting" and never reaches agy; a second Compact and a Clear are refused too', async () => {
    const r = rig([[...opened('S'), ...turn(3, 'S', 'hi'), out('session/prompt', 4), out('session/cancel'), res(4, { stopReason: 'cancelled' })]]);
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    const running = r.manager.compact('c');
    const send = (text: string, attachments?: string[]) => findChannel('native:send')!.handler({ sessionId: 'c', text, attachments }, { runtime: { agy: r.manager } } as never);
    expect(await send('wait for me')).toEqual({ status: 'failed', reason: 'compacting' });
    const picture = path.join(tmp, 'p.png');
    fs.writeFileSync(picture, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
    expect(await send('and this', [picture])).toEqual({ status: 'failed', reason: 'compacting' });
    expect(await r.manager.compact('c')).toEqual({ ok: false, reason: 'turn-in-flight' });
    expect(await r.manager.clear('c')).toEqual({ ok: false, reason: 'turn-in-flight' });
    await vi.waitFor(() => expect(prompts(r)).toEqual(['hello', '/compact']));
    r.manager.stop('c');
    await running;
    expect(prompts(r)).toEqual(['hello', '/compact']);
    expect(r.types().filter((t) => t === 'user-message')).toHaveLength(1);
  });

  it('a refusal by agy ends the card with agy\'s words and no error line in the chat; the chat goes on', async () => {
    const r = rig([[...opened('S'), ...turn(3, 'S', 'hi'), out('session/prompt', 4), err(4, -32603, 'boom'), ...turn(5, 'S', 'still here')]]);
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    expect(await r.manager.compact('c')).toEqual({ ok: false, reason: 'error', detail: expect.stringContaining('boom') });
    expect(r.compactions.at(-1)).toMatchObject({ phase: 'end', outcome: 'failed' });
    expect(r.types()).not.toContain('session-error');
    await say1(r, 'again');
  });

  it('a Compact after agy has died reopens the conversation first', async () => {
    const r = rig([[...opened('S'), ...turn(3, 'S', 'hi')], [out('initialize', 1), res(1), out('session/resume', 2), res(2), out('session/prompt', 3), res(3, { stopReason: 'end_turn' })]]);
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    process.kill((r.clients[0] as unknown as { child: { pid: number } }).child.pid, 'SIGKILL');
    await vi.waitFor(() => expect(r.states.at(-1)).toBe('dead'));
    expect(await r.manager.compact('c')).toEqual({ ok: true });
    expect(prompts(r, 1)).toEqual(['/compact']);
  });

  it('an early end (max_tokens) is a failure, never "compacted"', async () => {
    const r = rig([[...opened('S'), ...turn(3, 'S', 'hi'), out('session/prompt', 4), res(4, { stopReason: 'max_tokens' })]]);
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    expect(await r.manager.compact('c')).toEqual({ ok: false, reason: 'error', detail: 'Antigravity ended early (max_tokens).' });
    expect(r.types()).not.toContain('compact-summary');
  });

  it('agy dying half-way ends the card, and the next message reopens the same conversation', async () => {
    const r = rig([[...opened('S'), ...turn(3, 'S', 'hi'), out('session/prompt', 4)], [out('initialize', 1), res(1), out('session/resume', 2), res(2), ...turn(3, 'S', 'back')]]);
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    const running = r.manager.compact('c');
    await vi.waitFor(() => expect(prompts(r)).toHaveLength(2));
    process.kill((r.clients[0] as unknown as { child: { pid: number } }).child.pid, 'SIGKILL');
    expect(await running).toMatchObject({ ok: false, reason: 'error' });
    expect(r.compactions.map((c) => c.phase)).toEqual(['start', 'end']);
    expect(r.manager.isRunning('c')).toBe(false);
    const sending = say1(r, 'again');
    expect(await r.manager.compact('c')).toEqual({ ok: false, reason: 'turn-in-flight' }); // the message reopening the chat goes first
    await sending;
    expect(prompts(r, 1)).toEqual(['again']);
    expect(r.sent(1).find((m) => m.method === 'session/resume')!.params.sessionId).toBe('S');
  });

  it('a compaction agy starts on its own has no signal on record, so no marker is ever drawn from the numbers', async () => {
    const r = rig([[...opened('S'), out('session/prompt', 3), update('S', { sessionUpdate: 'usage_update', used: 900_000, size: 1_000_000 }),
      update('S', { sessionUpdate: 'usage_update', used: 20_000, size: 1_000_000 }), say('S', 'hi'), res(3, { stopReason: 'end_turn' })]]);
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    expect(r.types()).not.toContain('compact-summary');
    expect(r.compactions).toEqual([]);
  });
});

describe('a Compact agy does not finish', () => {
  /** Timers the test fires itself. */
  const clock = () => {
    const timers: Array<{ fn: () => void; ms: number; off: boolean }> = [];
    const later = (fn: () => void, ms: number) => { const t = { fn, ms, off: false }; timers.push(t); return () => { t.off = true; }; };
    return { later, timers, fire: (ms: number) => { const t = timers.find((x) => x.ms === ms && !x.off)!; t.off = true; t.fn(); } };
  };
  const start = async (r: AgyRig) => {
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    const done = r.manager.compact('c');
    await vi.waitFor(() => expect(prompts(r)).toHaveLength(2));
    return { done };
  };
  const DID_NOT_FINISH = { ok: false, reason: 'error', detail: 'Summarizing did not finish.' };

  it('is asked to stop after ten minutes; the chat is released and works on', async () => {
    const t = clock();
    const r = rig([[...opened('S'), ...turn(3, 'S', 'hi'), out('session/prompt', 4), out('session/cancel'), res(4, { stopReason: 'cancelled' }), ...turn(5, 'S', 'on')]], {}, {}, { later: t.later });
    const { done } = await start(r);
    expect(t.timers.map((x) => x.ms)).toEqual([COMPACT_LIMIT_MS]);
    expect(COMPACT_LIMIT_MS).toBe(10 * 60_000);
    expect(r.compactions).toHaveLength(1); // still running: nothing has called it failed
    t.fire(COMPACT_LIMIT_MS);
    expect(await done).toEqual(DID_NOT_FINISH);
    expect(r.compactions.at(-1)).toMatchObject({ phase: 'end', outcome: 'failed' });
    expect(r.types()).not.toContain('session-error');
    await say1(r, 'again');
    expect(r.clients).toHaveLength(1); // the same agy
  });

  it('is released even if agy ignores that: its process is replaced at the next message, in the same conversation', async () => {
    const t = clock();
    const r = rig([[...opened('S'), ...turn(3, 'S', 'hi'), out('session/prompt', 4), out('session/cancel')], [out('initialize', 1), res(1), out('session/resume', 2), res(2), ...turn(3, 'S', 'back')]], {}, {}, { later: t.later });
    const { done } = await start(r);
    t.fire(COMPACT_LIMIT_MS);
    await vi.waitFor(() => expect(t.timers).toHaveLength(2));
    expect(await r.manager.send('c', 'too soon')).toMatchObject({ compacting: true });
    t.fire(t.timers[1].ms);
    expect(await done).toEqual(DID_NOT_FINISH);
    expect(r.types()).not.toContain('session-error');
    await say1(r, 'again');
    expect(r.sent(1).find((m) => m.method === 'session/resume')!.params.sessionId).toBe('S');
    expect(prompts(r, 1)).toEqual(['again']);
  });

  it('a compaction that finishes in time leaves no limit behind', async () => {
    const t = clock();
    const r = rig([[...opened('S'), ...turn(3, 'S', 'hi'), out('session/prompt', 4), res(4, { stopReason: 'end_turn' })]], {}, {}, { later: t.later });
    const { done } = await start(r);
    expect(await done).toEqual({ ok: true });
    expect(t.timers.map((x) => x.off)).toEqual([true]);
  });

  it('Stop pressed while agy is being reopened for it counts: no /compact is sent', async () => {
    const r = rig([[...opened('S'), ...turn(3, 'S', 'hi')], [out('initialize', 1), res(1), out('session/resume', 2), res(2), ...turn(3, 'S', 'back')]]);
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    process.kill((r.clients[0] as unknown as { child: { pid: number } }).child.pid, 'SIGKILL');
    await vi.waitFor(() => expect(r.states.at(-1)).toBe('dead'));
    const running = r.manager.compact('c');
    expect(r.manager.stop('c')).toBe(true);
    expect(await running).toEqual({ ok: false, reason: 'interrupted' });
    expect(r.compactions.at(-1)).toMatchObject({ outcome: 'cancelled' });
    await say1(r, 'again');
    expect(prompts(r, 1)).toEqual(['again']);
  });

  it('agy refusing the saved model while it reopens does not give a silent compaction an empty reply', async () => {
    const r = rig([[...opened('S'), ...turn(3, 'S', 'hi')],
      [out('initialize', 1), res(1), out('session/resume', 2), res(2), out('session/set_model', 3), err(3, -32602, 'no such model'), out('session/prompt', 4), res(4, { stopReason: 'end_turn' })]]);
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    process.kill((r.clients[0] as unknown as { child: { pid: number } }).child.pid, 'SIGKILL');
    await vi.waitFor(() => expect(r.states.at(-1)).toBe('dead'));
    await r.manager.setModel('c', 'old-model'); // a dead chat keeps the choice and applies it when it reopens
    const before = r.events.length;
    expect(await r.manager.compact('c')).toEqual({ ok: true });
    expect(r.events.slice(before).map((e) => e.type)).toEqual(['session-error', 'compact-summary']);
  });
});

describe('Clear', () => {
  it('pressed twice is one Clear, and both presses succeed; a Compact meanwhile waits and finds nothing to compact', async () => {
    const r = rig([[...opened('OLD'), ...turn(3, 'OLD', 'hi')], opened('NEW')]);
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    const answers = await Promise.all([r.manager.clear('c'), r.manager.clear('c'), r.manager.compact('c')]);
    expect(answers).toEqual([{ ok: true }, { ok: true }, { ok: false, reason: 'nothing-to-compact' }]);
    expect(r.types().filter((t) => t === 'context-clear')).toHaveLength(1);
    expect(r.clients).toHaveLength(2);
  });

  it('is saved in one write: at no moment does the file hold the new conversation without the line', async () => {
    const store = newStore();
    const r = rig([[...opened('OLD'), ...turn(3, 'OLD', 'hi')], opened('NEW')], { store });
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    const header = vi.spyOn(store, 'updateHeader');
    const append = vi.spyOn(store, 'append');
    await r.manager.clear('c');
    expect(header).toHaveBeenCalledTimes(1);
    expect(header.mock.calls[0]).toEqual([tmp, 'c', { acpSessionId: 'NEW' }, expect.objectContaining({ type: 'context-clear' })]);
    expect(append).not.toHaveBeenCalled();
    expect((await store.readEvents(tmp, 'c')).at(-1)!.type).toBe('context-clear');
    expect((await store.readHeader(tmp, 'c'))!.acpSessionId).toBe('NEW');
  });

  const cleared = (events: TranscriptEvent[]) => events.map((e) => e.type);

  it('gives the same chat a new agy conversation that is told nothing, keeps the older messages on file above one marker, and a reopen resumes the NEW one', async () => {
    const store = newStore();
    const r = rig([[...opened('OLD'), ...turn(3, 'OLD', 'secret plan')], [...opened('NEW'), ...turn(3, 'NEW', 'fresh')]], { store });
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    expect(await r.manager.clear('c')).toEqual({ ok: true });
    expect(r.types().at(-1)).toBe('context-clear');
    expect(r.manager.has('c')).toBe(true);
    expect(JSON.stringify(r.sent(1))).not.toContain('secret plan');
    expect(r.sides.filter((s) => s.kind === 'context-restored')).toEqual([]);
    expect(await r.manager.compact('c')).toEqual({ ok: false, reason: 'nothing-to-compact' });
    await say1(r, 'after');
    expect(cleared(await store.readEvents(tmp, 'c'))).toEqual(['user-message', 'assistant-text', 'turn-complete', 'context-clear', 'user-message', 'assistant-text', 'turn-complete']);
    expect((await store.readHeader(tmp, 'c'))!.acpSessionId).toBe('NEW');
    expect((await store.list()).map((e) => e.sessionId)).toEqual(['c']); // one chat, not two

    await r.manager.destroy('c');
    const again = rig([[out('initialize', 1), res(1), out('session/resume', 2), res(2)]], { store });
    expect(await again.manager.resume('c')).toMatchObject({ via: 'resume', agySessionId: 'NEW' });
  });

  it('when agy has lost the conversation after a Clear, only what was said since is handed back', async () => {
    const store = newStore();
    const r = rig([[...opened('OLD'), ...turn(3, 'OLD', 'secret plan')], [...opened('NEW'), ...turn(3, 'NEW', 'fresh words')]], { store });
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    await r.manager.clear('c');
    await say1(r, 'after');
    await r.manager.destroy('c');
    const gone = [out('initialize', 1), res(1), out('session/resume', 2), err(2, -32602, 'not found'), out('session/load', 3), err(3, -32602, 'not found')] as Step[];
    const again = rig([gone, opened('NEWER')], { store });
    expect(await again.manager.resume('c')).toMatchObject({ via: 'reseed' });
    const told = JSON.stringify(again.sent(1));
    expect(told).toContain('fresh words');
    expect(told).not.toContain('secret plan');
  });

  it('a chat cleared and then reopened with nothing said since starts empty, with no "restored" note', async () => {
    const store = newStore();
    const r = rig([[...opened('OLD'), ...turn(3, 'OLD', 'secret plan')], opened('NEW')], { store });
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    await r.manager.clear('c');
    await r.manager.destroy('c');
    const gone = [out('initialize', 1), res(1), out('session/resume', 2), err(2, -32602, 'not found'), out('session/load', 3), err(3, -32602, 'not found')] as Step[];
    const again = rig([gone, opened('NEWER')], { store });
    await again.manager.resume('c');
    expect(JSON.stringify(again.sent(1))).not.toContain('secret plan');
    expect(again.sides.filter((s) => s.kind === 'context-restored')).toEqual([]);
    expect(await again.manager.compact('c')).toEqual({ ok: false, reason: 'nothing-to-compact' });
  });

  it('a Clear that fails changes nothing: no marker, and the next message goes to the old conversation', async () => {
    const store = newStore();
    const r = rig([[...opened('OLD'), ...turn(3, 'OLD', 'hi')], [out('initialize', 1), res(1), out('session/new', 2), err(2, -32603, 'no room')],
      [out('initialize', 1), res(1), out('session/resume', 2), res(2), ...turn(3, 'OLD', 'still me')]], { store });
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    const clearing = r.manager.clear('c');
    // Written for a fresh conversation, so it must not land in the old one.
    const typed = r.manager.send('c', 'new topic');
    expect(await clearing).toEqual({ ok: false, reason: 'error', detail: expect.stringContaining('no room') });
    expect(await typed).toMatchObject({ status: 'not-sent' });
    expect(r.types()).not.toContain('context-clear');
    expect((await store.readHeader(tmp, 'c'))!.acpSessionId).toBe('OLD');
    await say1(r, 'again');
    expect(r.sent(2).find((m) => m.method === 'session/resume')!.params.sessionId).toBe('OLD');
  });

  it('a message sent while clearing waits, and lands in the new conversation below the marker', async () => {
    const r = rig([[...opened('OLD'), ...turn(3, 'OLD', 'hi')], [...opened('NEW'), ...turn(3, 'NEW', 'fresh')]]);
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    const clearing = r.manager.clear('c');
    expect(await r.manager.send('c', 'new topic')).toMatchObject({ status: 'delivered' });
    await clearing;
    await ended(r, 2);
    expect(r.types().slice(3)).toEqual(['context-clear', 'user-message', 'assistant-text', 'turn-complete']);
    expect(prompts(r, 1)).toEqual(['new topic']);
  });

  it('keeps the chat\'s name: agy names its new conversation, but Clear does not rename the chat, also after a reopen', async () => {
    const store = newStore();
    const named = (id: number, sid: string, title: string) => [out('session/prompt', id), update(sid, { sessionUpdate: 'session_info_update', title }), say(sid, 'x'), res(id, { stopReason: 'end_turn' })] as Step[];
    const r = rig([[...opened('OLD'), ...named(3, 'OLD', 'First')], opened('NEW')], { store });
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    await r.manager.clear('c');
    await r.manager.destroy('c');
    const again = rig([[out('initialize', 1), res(1), out('session/resume', 2), res(2), ...named(3, 'NEW', 'Second')]], { store });
    await again.manager.resume('c');
    await say1(again);
    expect([...r.sides, ...again.sides].flatMap((s) => (s.kind === 'title' ? [s.title] : []))).toEqual(['First']);
    expect((await store.readHeader(tmp, 'c'))!.title).toBe('First');
  });

  it('Compact, then Clear, as the first thing done in a reopened chat', async () => {
    const store = newStore();
    const r = rig([[...opened('OLD'), ...turn(3, 'OLD', 'hi')]], { store });
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    await r.manager.destroy('c');
    const again = rig([[out('initialize', 1), res(1), out('session/resume', 2), res(2), out('session/prompt', 3), res(3, { stopReason: 'end_turn' })], [...opened('NEW'), ...turn(3, 'NEW', 'fresh')]], { store });
    const reopening = again.manager.resume('c');
    // Too early on another screen: refused, and the reopening goes on.
    expect(await again.manager.clear('c')).toMatchObject({ ok: false });
    expect(await again.manager.compact('c')).toMatchObject({ ok: false });
    await reopening;
    expect(await again.manager.compact('c')).toEqual({ ok: true });
    expect(prompts(again)).toEqual(['/compact']);
    expect(await again.manager.clear('c')).toEqual({ ok: true });
    await say1(again, 'new topic');
    expect(prompts(again, 1)).toEqual(['new topic']);
    expect((await store.readHeader(tmp, 'c'))!.acpSessionId).toBe('NEW');
    expect((await store.readEvents(tmp, 'c')).map((e) => e.type)).toEqual([
      'user-message', 'assistant-text', 'turn-complete', 'compact-summary', 'context-clear', 'user-message', 'assistant-text', 'turn-complete']);
  });

  it('buildReseed keeps only what follows the LAST clear', () => {
    const ev = (type: string, text = '') => ({ type, sessionId: 's', uuid: text, timestamp: 1, data: { text } }) as unknown as TranscriptEvent;
    const seed = buildReseed([ev('user-message', 'one'), ev('context-clear'), ev('user-message', 'two'), ev('context-clear'), ev('user-message', 'three')])!;
    expect(seed.included).toBe(1);
    expect(seed.text).toContain('three');
    expect(seed.text).not.toMatch(/User: (one|two)/);
    expect(buildReseed([ev('user-message', 'one'), ev('context-clear')])).toBeNull();
  });
});

describe('Compact and Clear beside open cards, background commands and the task list', () => {
  const tool = (sid: string, over: Record<string, unknown>) => update(sid, { sessionUpdate: 'tool_call', toolCallId: 'cmd', status: 'in_progress', kind: 'execute', name: 'run_command', rawInput: { CommandLine: 'serve', IsDaemon: true }, ...over });
  const permission = (id: number, sid: string): Step => ({ dir: 'in', msg: { jsonrpc: '2.0', id, method: 'session/request_permission', params: {
    sessionId: sid, toolCall: { toolCallId: `ask-${id}`, kind: 'execute', name: 'run_command', rawInput: { CommandLine: 'ls' } }, options: [{ optionId: 'ok', name: 'Allow', kind: 'allow_once' }] } } });
  const form = recordedLines('ask-accept').find((l) => l.msg.method === 'elicitation/create')!.msg.params as Record<string, unknown>;
  const question = (id: string, sid: string): Step => ({ dir: 'in', msg: { jsonrpc: '2.0', id, method: 'elicitation/create', params: { ...form, sessionId: sid, toolCallId: `q-${id}` } } });
  const answerTo = (id: number | string): Step => ({ dir: 'out', msg: { jsonrpc: '2.0', id, result: {} } });
  /** A manager whose cards are collected, so a test can see one open and close. */
  const withCards = (scripts: Step[][], deps = {}) => {
    const hooks: Array<{ type: string; payload: Record<string, any> }> = [];
    const r = rig(scripts, deps, { hook: (e) => hooks.push(e as never) });
    const raised = () => hooks.filter((h) => h.type === 'PermissionRequest').map((h) => h.payload._requestId as string);
    const closed = () => hooks.filter((h) => h.type !== 'PermissionRequest').map((h) => h.payload._requestId as string);
    return { r, raised, closed };
  };
  const results = (r: AgyRig, id: string) => r.events.filter((e) => e.type === 'tool-result' && e.data.toolUseId === id).map((e) => (e.data as { toolResult?: string }).toolResult);

  it.each([['an approval', permission(90, 'S'), 90], ['a question', question('90', 'S'), '90']] as const)('both are refused while %s waits, and its card stays and still answers agy', async (_what, ask, id) => {
    const { r, raised, closed } = withCards([[...opened('S'), out('session/prompt', 3), ask, answerTo(id), say('S', 'done'), res(3, { stopReason: 'end_turn' })]]);
    await r.manager.create('c', { cwd: tmp });
    await r.manager.send('c', 'hello');
    await vi.waitFor(() => expect(raised()).toHaveLength(1));
    expect(await r.manager.compact('c')).toEqual({ ok: false, reason: 'turn-in-flight' });
    expect(await r.manager.clear('c')).toEqual({ ok: false, reason: 'turn-in-flight' });
    expect(closed()).toEqual([]);
    expect(r.clients).toHaveLength(1);
    await r.manager.respondPermission(raised()[0], id === 90 ? { behavior: 'allow' } as never : { behavior: 'deny' } as never);
    await ended(r, 1);
  });

  // Not recorded: agy asking after the turn's end (a helper still at work could). The card must not outlive the agy that asked.
  it.each([['an approval', permission(90, 'OLD')], ['a question', question('90', 'OLD')]] as const)('Clear closes %s agy raised after the turn ended, above the line, and nothing can answer it later', async (_what, ask) => {
    const { r, raised, closed } = withCards([[...opened('OLD'), ...turn(3, 'OLD', 'hi'), out('session/set_model', 4), res(4), ask], [...opened('NEW'), out('session/set_model', 3), res(3)]]);
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    await r.manager.setModel('c', 'any'); // only to make the fake agy ask after the turn, not with it
    await vi.waitFor(() => expect(raised()).toHaveLength(1));
    expect(await r.manager.clear('c')).toEqual({ ok: true });
    expect(closed()).toEqual(raised());
    if (_what === 'a question') expect(results(r, 'q-90')).toEqual(['This question closed before you answered it.']);
    expect(r.types().at(-1)).toBe('context-clear');
  });

  it('a command left running is finished honestly before the line, since Clear closes the agy that ran it, and it is saved that way', async () => {
    const store = newStore();
    const { r } = withCards([[...opened('OLD'), out('session/prompt', 3), tool('OLD', {}), res(3, { stopReason: 'end_turn' })], opened('NEW')], { store });
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    expect(await r.manager.clear('c')).toEqual({ ok: true });
    expect(results(r, 'cmd')).toEqual(['', 'Antigravity closed while this command was running.']);
    expect(r.types().slice(-3)).toEqual(['tool-result', 'background-task', 'context-clear']);
    expect((await store.readEvents(tmp, 'c')).map((e) => e.type).slice(-3)).toEqual(['tool-result', 'background-task', 'context-clear']);
  });

  it('a command left running is also finished when a Compact agy never answers costs it its process', async () => {
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const r = rig([[...opened('S'), out('session/prompt', 3), tool('S', {}), res(3, { stopReason: 'end_turn' }), out('session/prompt', 4), out('session/cancel')]], {}, {}, { later: (fn, ms) => { timers.push({ fn, ms }); return () => undefined; } });
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    const done = r.manager.compact('c');
    await vi.waitFor(() => expect(prompts(r)).toHaveLength(2));
    timers[0].fn();
    await vi.waitFor(() => expect(timers).toHaveLength(2));
    timers[1].fn();
    await done;
    expect(results(r, 'cmd')).toEqual(['', 'Antigravity closed while this command was running.']);
  });

  it('an earlier command that ends during a Compact is not the Compact speaking: its card finishes and no empty reply is drawn', async () => {
    const r = rig([[...opened('S'), out('session/prompt', 3), tool('S', {}), res(3, { stopReason: 'end_turn' }), out('session/prompt', 4),
      tool('S', { sessionUpdate: 'tool_call_update', status: 'completed', rawOutput: { output: 'Command exited with code 0.\n\nCommand output:\nbye', exit_code: 0 } }), res(4, { stopReason: 'end_turn' })]]);
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    const before = r.events.length;
    expect(await r.manager.compact('c')).toEqual({ ok: true });
    expect(r.events.slice(before).map((e) => e.type)).toEqual(['tool-result', 'background-task', 'compact-summary']);
  });

  it('after a Clear nothing is taken for a call from before it, even when agy uses the same ids again: the task list and the commands get new cards', async () => {
    const steps = (sid: string, id: string, title: string) => tool(sid, { toolCallId: id, kind: 'other', name: 'update_steps', status: 'completed', rawInput: { steps: [{ title, status: 'in_progress' }] } });
    const one = (sid: string, title: string) => [out('session/prompt', 3), steps(sid, 'list', title), tool(sid, {}), res(3, { stopReason: 'end_turn' })];
    const { r } = withCards([[...opened('OLD'), ...one('OLD', 'old step')], [...opened('NEW'), ...one('NEW', 'new step')]]);
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    await r.manager.clear('c');
    const at = r.events.length;
    await say1(r, 'after');
    const uses = r.events.slice(at).filter((e) => e.type === 'tool-use').map((e) => [e.data.toolUseId, e.data.toolName]);
    expect(uses).toEqual([['list', 'TodoWrite'], ['cmd', 'Bash']]);
    expect(r.events.filter((e) => e.type === 'background-task')).toHaveLength(1); // only the old one has ended
  });
});

// Reports are handed over by the test; the plugin and its channel have their own tests.
describe('Compact, Clear and Stop beside a running sub-agent', () => {
  const CHILD = 'd70784cc-0000-4000-8000-000000000001';
  const launch = (sid: string): Step[] => ['in_progress', 'completed'].map((status) => update(sid, { sessionUpdate: 'tool_call', toolCallId: 'launch', status, kind: 'other', name: 'invoke_subagent', rawInput: { Prompt: 'p', Role: 'Reader', TypeName: 'research' } }));
  const begun = (root: string): AgyReport => ({ event: 'PostToolUse', root, conversation: root, call: { id: 'launch', name: 'invoke_subagent', args: {} }, result: `"conversationId": "${CHILD}"` });
  const step = (root: string, id = 's1'): AgyReport => ({ event: 'PostToolUse', root, conversation: CHILD, call: { id, name: 'read_file', args: { Path: '/a' } }, result: 'x' });
  const withReports = (scripts: Step[][], host: Parameters<typeof rig>[3] = {}, publish: Parameters<typeof rig>[2] = {}) => {
    const lines: Array<(r: AgyReport) => void> = [];
    const plugin = { beforeChat: async () => undefined, accept: vi.fn(), notice: async () => ({ needed: false, plugin: true }), status: vi.fn(), install: vi.fn(), remove: vi.fn() };
    const r = rig(scripts, { reporter: { plugin, channel: { open: async (hear) => { lines.push(hear); return { env: {}, close: () => undefined }; } } } }, publish, host);
    return { r, lines, launched: () => vi.waitFor(() => expect(r.types()).toContain('tool-result')),
      ends: () => r.events.flatMap((e) => (e.type === 'background-task' ? [e.data.backgroundTask.status] : [])), steps: () => r.events.filter((e) => e.type === 'tool-use' && (e.data as { parentAgentToolUseId?: string }).parentAgentToolUseId).length };
  };

  // Not recorded: a sub-agent using agy's question form. The id shape is the one its approvals have.
  it('its question carries who asks, and the answer finishes the step on its card', async () => {
    const form = recordedLines('ask-accept').find((l) => l.msg.method === 'elicitation/create')!.msg.params as Record<string, unknown>;
    const hooks: Array<Record<string, any>> = [];
    const { r, lines, launched } = withReports([[...opened('S'), out('session/prompt', 3), ...launch('S'), out('session/prompt', 4),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 'q', method: 'elicitation/create', params: { ...form, sessionId: 'S', toolCallId: `${CHILD}:ask` } } }, { dir: 'out', msg: { jsonrpc: '2.0', id: 'q' } }]],
    {}, { hook: (e) => hooks.push(e.payload) });
    await r.manager.create('c', { cwd: tmp });
    await r.manager.send('c', 'go');
    await launched();
    lines[0](begun('S'));
    void r.manager.send('c', 'now ask');
    await vi.waitFor(() => expect(hooks).toHaveLength(1));
    expect(hooks[0].specialist).toEqual({ childId: CHILD, agentType: 'research', title: 'Reader', parentToolCallId: 'launch' });
    r.manager.respondPermission(hooks[0]._requestId, { decision: { behavior: 'deny' } });
    expect(r.events.at(-1)).toMatchObject({ type: 'tool-result', data: { toolUseId: `${CHILD}:ask`, parentAgentToolUseId: 'launch', toolResult: 'You closed this question without answering.' } });
  });

  it('Stop ends it', async () => {
    const { r, lines, launched, ends } = withReports([[...opened('S'), out('session/prompt', 3), ...launch('S'), out('session/cancel'), res(3, { stopReason: 'cancelled' })]]);
    await r.manager.create('c', { cwd: tmp });
    await r.manager.send('c', 'go');
    await launched();
    lines[0](begun('S'));
    expect(ends()).toEqual([]);
    r.manager.stop('c');
    await vi.waitFor(() => expect(ends()).toEqual(['stopped']));
  });

  it('a Stop agy does not act on ends it too, when its process is replaced', async () => {
    const timers: Array<() => void> = [];
    const { r, lines, launched, ends } = withReports([[...opened('S'), out('session/prompt', 3), ...launch('S'), out('session/cancel')]], { later: (fn) => { timers.push(fn); return () => undefined; } });
    await r.manager.create('c', { cwd: tmp });
    await r.manager.send('c', 'go');
    await launched();
    lines[0](begun('S'));
    r.manager.stop('c');
    expect(ends()).toEqual([]);
    timers[0]();
    await vi.waitFor(() => expect(ends()).toEqual(['stopped']));
    expect(r.types()).toContain('user-interrupt');
  });

  it('a Compact agy never answers ends the one it started, when its process is replaced', async () => {
    const timers: Array<() => void> = [];
    const { r, lines, ends } = withReports([[...opened('S'), ...turn(3, 'S', 'hi'), out('session/prompt', 4), ...launch('S'), out('session/cancel')]], { later: (fn) => { timers.push(fn); return () => undefined; } });
    await r.manager.create('c', { cwd: tmp });
    await say1(r);
    const done = r.manager.compact('c');
    await vi.waitFor(() => expect(r.types()).toContain('tool-use'));
    await vi.waitFor(() => expect(r.types()).toContain('tool-result'));
    lines[0](begun('S')); lines[0](step('S'));
    timers[0]();
    await vi.waitFor(() => expect(timers).toHaveLength(2));
    timers[1]();
    expect(await done).toMatchObject({ ok: false });
    expect(ends().at(-1)).toBe('stopped');
  });

  it('after a Clear no report from before it reaches the chat, and one from after it draws on the new call, even with the same ids', async () => {
    const { r, lines, launched, ends, steps } = withReports([
      [...opened('OLD'), out('session/prompt', 3), ...launch('OLD'), res(3, { stopReason: 'end_turn' })],
      [...opened('NEW'), out('session/prompt', 3), ...launch('NEW'), out('session/prompt', 4)]]);
    await r.manager.create('c', { cwd: tmp });
    await r.manager.send('c', 'go');
    await launched(); await ended(r, 1);
    lines[0](begun('OLD')); lines[0](step('OLD'));
    expect(ends().at(-1)).toBe('ended'); // nothing ever said it had finished
    expect(steps()).toBe(1);
    expect(await r.manager.clear('c')).toEqual({ ok: true });
    const length = r.events.length;
    for (const line of lines) { line(step('OLD', 's2')); line({ event: 'Stop', root: 'OLD', conversation: CHILD, idle: true, reason: 'ERROR' }); }
    expect(r.events).toHaveLength(length);
    await r.manager.send('c', 'again');
    await vi.waitFor(() => expect(r.events.slice(length).map((e) => e.type)).toContain('tool-result'));
    const before = steps();
    lines[1](step('NEW')); // its launch is not known yet: nothing may borrow the old conversation's
    expect(steps()).toBe(before);
    lines[1](begun('NEW'));
    expect(steps()).toBe(before + 1);
  });
});

describe('the channels', () => {
  const native = { compact: vi.fn(), clear: vi.fn() };
  const ctx = (agy: object) => ({ runtime: { agy, nativeHost: native } }) as never;
  it('native:compact and native:clear go to agy for its chats, and to the built-in assistant for every other', async () => {
    const agy = { has: (id: string) => id === 'a', compact: vi.fn(async () => ({ ok: true })), clear: vi.fn(async () => ({ ok: true })) };
    await findChannel('native:compact')!.handler({ sessionId: 'a', focus: 'keep x' }, ctx(agy));
    await findChannel('native:clear')!.handler({ sessionId: 'a' }, ctx(agy));
    expect(agy.compact).toHaveBeenCalledWith('a', 'keep x');
    expect(agy.clear).toHaveBeenCalledWith('a');
    expect(native.compact).not.toHaveBeenCalled();
    expect(native.clear).not.toHaveBeenCalled();
    await findChannel('native:compact')!.handler({ sessionId: 'n' }, ctx(agy));
    await findChannel('native:clear')!.handler({ sessionId: 'n' }, ctx(agy));
    expect(native.compact).toHaveBeenCalledTimes(1);
    expect(native.clear).toHaveBeenCalledTimes(1);
  });
});
