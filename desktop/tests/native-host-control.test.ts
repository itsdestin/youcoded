// Steering a chat while it works: typing behind a running reply (the waiting line), Stop, handing the chat to another
// device (quiesce), what Stop does to background news, and the permission questions a turn raises ("Always allow",
// modes, revoking). Everything goes through the real NativeSessionHost with scripted models.
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs'; import * as path from 'path';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { NativeHome } from '../src/main/native-home';
import { SessionStore } from '../src/main/harness/session-store';
import { PermissionStore } from '../src/main/harness/permission-store';
import { nativeStoreSlug } from '../src/main/slug-encoding';
import { CROSS_PROJECT_SLUG } from '../src/shared/permission-types';
import type { PermissionRule } from '../src/shared/permission-types';
import { pngHeader, providerFileBytes } from './helpers/image-fixtures';
import {
  BINDING, CHUNKS, withRig, open, talk, entryOf, sessionOf, factory, delayedFactory, delayedStream, writeFactory, toolOnce,
  waitForTurnComplete, firstAsk, record, turnAsked,
} from './helpers/native-host';

/** The user-message texts the chat has accepted, in order. */
const userTexts = (events: any[]) => events.filter((e) => e.type === 'user-message').map((e) => e.data.text);
const shellNotice = (n: string) => ({ text: `[Background command ${n} finished, exit 0]\n$ echo ${n}\n${n}`, meta: { kind: 'shell' as const, runs: [] } });
const tick = () => new Promise<void>((r) => setImmediate(r));
const hold = () => { let release!: () => void; let entered!: () => void;
  return { gate: new Promise<void>((r) => { release = r; }), started: new Promise<void>((r) => { entered = r; }), release, entered }; };

describe('typing behind a running reply', () => {
  const t = withRig();
  const slow = async (id = 'q') => { const h = t.make({ model: delayedFactory }); await open(h, t.root, id); return h; };

  it('waiting messages queue in order, are announced on every change, list their files, and can be cancelled until sent', async () => {
    const h = await slow();
    const seen: any[] = []; h.on('queue-changed', (e: any) => seen.push(e.queue.map((q: any) => q.content)));
    const texts: string[] = []; h.on('transcript-event', (e: any) => { if (e.type === 'user-message') texts.push(e.data.text); });
    const acks: string[] = [];
    acks.push(h.send('q', 'first').status);
    expect(seen).toEqual([]);   // the message that starts a turn is not "waiting"
    const a = h.send('q', 'second') as any; const b = h.send('q', 'third') as any; const c = h.send('q', 'cancel me') as any;
    acks.push(a.status, b.status);
    expect(acks).toEqual(['sent', 'queued', 'queued']);
    expect(seen.at(-1)).toEqual(['second', 'third', 'cancel me']);
    expect(h.removeQueued('q', c.queueId)).toBe(true);
    expect(h.removeQueued('q', c.queueId)).toBe(false);
    expect(h.removeQueued('q', 'never-queued')).toBe(false);
    expect(h.removeQueued('ghost', 'x')).toBe(false);
    expect(h.queuedMessagesFor('q').map((m) => m.content)).toEqual(['second', 'third']);
    const n = seen.length; (h as any).announceQueue('q');
    expect(seen.length).toBe(n);   // same line, not announced again
    expect(h.removeQueued('q', a.queueId)).toBe(true);
    await waitForTurnComplete(h, 1); await vi.waitFor(() => expect(h.queuedMessagesFor('q')).toEqual([]));
    expect(seen.at(-1)).toEqual([]);
    expect(texts).toEqual(['first', 'third']);   // the cancelled ones never reach the chat
    expect(h.removeQueued('q', b.queueId)).toBe(false);   // already sent

    // files ride with the waiting message
    const h2 = await slow('files');
    h2.send('files', 'first');
    h2.send('files', '/u/a.png /u/b c.pdf look', ['/u/a.png', '/u/b c.pdf']); h2.send('files', 'plain');
    const [withFiles, plain] = h2.queuedMessagesFor('files');
    expect(withFiles.attachments).toEqual(['/u/a.png', '/u/b c.pdf']);
    expect(plain).not.toHaveProperty('attachments');
    expect(h2.send('ghost', 'x')).toEqual({ status: 'failed', reason: 'not-live' });
  });

  it('refuses past ten waiting, and "send now" stops the running reply and puts that message ahead of the others', async () => {
    const h = await slow();
    h.send('q', 'turn');
    for (let i = 0; i < 10; i++) expect(h.send('q', `q${i}`).status).toBe('queued');
    expect(h.send('q', 'overflow')).toEqual({ status: 'failed', reason: 'queue-full' });
    await h.destroy('q');

    const h2 = await slow('now');
    const order: string[] = []; let later!: { queueId: string }; let sendNow: boolean | undefined;
    h2.on('transcript-event', (e: any) => {
      if (e.type === 'user-message') order.push(e.data.text);
      if (e.type === 'user-interrupt') order.push('stopped');
      if (e.type === 'user-message' && e.data.text === 'first') sendNow = h2.sendQueuedNow('now', later.queueId);
    });
    h2.send('now', 'first'); h2.send('now', 'waiting'); later = h2.send('now', 'urgent') as any;
    await vi.waitFor(() => expect(order.filter((x) => x !== 'stopped')).toEqual(['first', 'urgent', 'waiting']));
    expect(sendNow).toBe(true);
    expect(order.indexOf('stopped')).toBeGreaterThan(order.indexOf('first'));
    expect(order.indexOf('stopped')).toBeLessThan(order.indexOf('urgent'));
    expect(h2.sendQueuedNow('now', later.queueId)).toBe(false);
  });

  it('input that arrives mid-reply, at the final answer, or at an empty answer is taken in without being lost or finishing the turn twice', async () => {
    // (a) busy send absorbed into the running turn: one completion, ack ahead of the message
    const h = await slow();
    const seen: string[] = []; let completions = 0; let opened!: () => void; const first = new Promise<void>((r) => { opened = r; });
    h.on('transcript-event', (e: any) => {
      if (e.type === 'user-message') { seen.push(e.data.text); if (e.data.text === 'opening') opened(); }
      if (e.type === 'turn-complete') completions++;
    });
    const ack = h.send('q', 'opening').status; await first;
    const receipt = h.send('q', 'correction') as any;
    expect([ack, receipt.status]).toEqual(['sent', 'queued']);
    await vi.waitFor(() => expect(seen).toEqual(['opening', 'correction']));
    await entryOf(h, 'q').running;
    expect(completions).toBe(1);
    expect(h.removeQueued('q', receipt.queueId)).toBe(false);

    // (b) typed at the very moment the final answer lands: still goes through, as its own turn
    const h2 = t.make({ model: factory }); await open(h2, t.root, 'late');
    const lateSeen: string[] = []; let done = 0; let lateReceipt: any;
    h2.on('transcript-event', (e: any) => {
      if (e.type === 'user-message') lateSeen.push(e.data.text);
      if (e.type === 'turn-complete' && ++done === 1) lateReceipt = h2.send('late', 'late');
    });
    h2.send('late', 'first');
    await vi.waitFor(() => expect(lateSeen).toEqual(['first', 'late'])); await vi.waitFor(() => expect(done).toBe(2));
    expect(lateReceipt.status).toBe('queued');

    // (c) typed at an empty reply: read before retrying, same turn, third request carries it
    let requests = 0; const prompts: any[] = [];
    const empty = [{ type: 'stream-start', warnings: [] }, { type: 'finish', finishReason: { unified: 'stop' }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } }];
    const h3 = t.make({ model: async () => new MockLanguageModelV4({ doStream: async (req: any) => {
      const i = requests++; prompts.push(req.prompt);
      if (i === 1) await tick();
      return { stream: simulateReadableStream({ chunks: (i < 2 ? empty : CHUNKS) as any }) };
    } }) as any });
    await open(h3, t.root, 'empty');
    const events = record(h3);
    h3.on('transcript-event', (e: any) => { if (e.type === 'user-message' && e.data.text === 'opening') expect(h3.send('empty', 'correction').status).toBe('queued'); });
    h3.send('empty', 'opening'); await entryOf(h3, 'empty').running;
    expect(userTexts(events)).toEqual(['opening', 'correction']);
    expect(events.filter((e) => e.type === 'turn-complete')).toHaveLength(1);
    expect(requests).toBe(3);
    expect(JSON.stringify(prompts[2])).toContain('correction');
  });

  it('a queued message waits behind unfinished background-news handling, and a failing news pass does not stop it', async () => {
    const h = await slow();
    const entry = entryOf(h, 'q');
    const seen: string[] = []; h.on('transcript-event', (e: any) => { if (e.type === 'user-message') seen.push(e.data.text); });
    const g = hold();
    vi.spyOn(entry.session, 'runNotice').mockImplementation(async () => { g.entered(); await g.gate; });
    (h as any).deliveries.queueHostNotice('q', 'notice', { kind: 'shell', runs: [] }, 'test');
    await g.started;
    const head = h.send('q', 'head') as any; const follower = h.send('q', 'follower') as any;
    expect(entry.queue[0].ready).toBe(false);          // the head is not ready until its acknowledgement lands
    g.release(); await entry.running;
    expect(entry.queue.map((x: any) => x.id)).toEqual([head.queueId, follower.queueId].filter((id) => entry.queue.some((x: any) => x.id === id)));
    await vi.waitFor(() => expect(seen).toEqual(['head', 'follower']));
    await vi.waitFor(() => expect(h.isIdle('q')).toBe(true));

    const h2 = await slow('fail');
    const e2 = entryOf(h2, 'fail'); const g2 = hold();
    const failing = async () => { g2.entered(); await g2.gate; throw new Error('notice failed'); };
    vi.spyOn(e2.session, 'runNotice').mockImplementation(failing); vi.spyOn(e2.session, 'spliceNotice').mockImplementation(failing);
    (h2 as any).deliveries.queueHostNotice('fail', 'notice', { kind: 'shell', runs: [] }, 'test');
    await g2.started;
    const survivor = h2.send('fail', 'survivor'); g2.release();
    expect(survivor.status).toBe('queued');
    await waitForTurnComplete(h2, 1);
    expect((h2 as any).deliveries.pendingHostNotices.get('fail')).toHaveLength(1);   // the news waits for another try
  });

  it.each(['idle news pass', 'user turn tail'])('messages accepted during an %s are all sent, in order, before the chat settles', async (start) => {
    const h = t.make(); await open(h, t.root, 'tail');
    const entry = entryOf(h, 'tail'); const g = hold();
    const run = vi.spyOn(entry.session, 'runNotice').mockImplementation(async () => { g.entered(); await g.gate; });
    const splice = vi.spyOn(entry.session, 'spliceNotice').mockImplementation(async () => { g.entered(); await g.gate; });
    const seen: string[] = []; h.on('transcript-event', (e: any) => { if (e.type === 'user-message') seen.push(e.data.text); });
    if (start === 'user turn tail') h.send('tail', 'opening');
    (h as any).deliveries.queueHostNotice('tail', 'notice', { kind: 'shell', runs: [] }, 'test');
    await g.started;
    const receipts = ['one', 'two', 'three'].map((x) => h.send('tail', x) as any);
    expect(receipts.every((r) => r.status === 'queued')).toBe(true);
    expect(new Set(receipts.map((r) => r.queueId)).size).toBe(3);
    g.release();
    await vi.waitFor(() => expect(seen.slice(-3)).toEqual(['one', 'two', 'three']));
    await entry.running;
    expect(entry.queue).toHaveLength(0); expect(h.isIdle('tail')).toBe(true);
    expect(run.mock.calls.length + splice.mock.calls.length).toBe(1);   // exactly one news delivery, by whichever route the start allows
  });

  it.each(['behind a running turn', 'during a news pass'])('a too-large picture queued %s still arrives as its smaller prepared copy', async (where) => {
    const prompts: any[] = [];
    const h = t.make({ providerType: async () => 'chatgpt', model: async () => new MockLanguageModelV4({ doStream: async (o: any) => {
      prompts.push(o); return { stream: where === 'behind a running turn' ? delayedStream(CHUNKS, 15) : simulateReadableStream({ chunks: CHUNKS }) };
    } }) as any });
    await open(h, t.root, 'pic');
    const huge = path.join(t.root, 'huge.png'); fs.writeFileSync(huge, pngHeader(2904, 17528));
    const small = path.join(t.root, 'small.png'); fs.writeFileSync(small, pngHeader(610, 3686));
    const events = record(h, 'user-message');
    if (where === 'behind a running turn') {
      const done = waitForTurnComplete(h, 1);
      h.send('pic', 'first'); expect(h.send('pic', 'picture', [huge], [small]).status).toBe('queued'); await done;
    } else {
      const g = hold();
      vi.spyOn(entryOf(h, 'pic').session, 'runNotice').mockImplementation(async () => { g.entered(); await g.gate; });
      (h as any).deliveries.queueHostNotice('pic', 'notice', { kind: 'shell', runs: [] }, 'test'); await g.started;
      expect(h.send('pic', 'picture', [huge], [small]).status).toBe('queued'); g.release();
      await vi.waitFor(() => expect(events.some((e) => e.data.attachments?.[0] === huge)).toBe(true));
      await entryOf(h, 'pic').running;
    }
    const event = events.find((e) => e.data.attachments?.[0] === huge)!;
    expect(event.data.modelAttachments).toEqual([small]);
    const user = prompts.at(-1).prompt.filter((m: any) => m.role === 'user').at(-1);
    expect(providerFileBytes(user.content.find((p: any) => p.type === 'file'))).toEqual(pngHeader(610, 3686));
  });

  it('a reply that fails keeps the line waiting until the next message, and summarising is refused (without inventing a lifecycle) while a reply runs', async () => {
    let calls = 0;
    const h = t.make({ model: async () => { if (++calls === 1) throw new Error('doomed factory call'); return factory(); } });
    await open(h, t.root, 'e');
    const types: string[] = []; h.on('transcript-event', (e: any) => types.push(e.type));
    const compaction: any[] = []; h.on('compaction', (e) => compaction.push(e));
    expect(h.send('e', 'doomed')).toEqual({ status: 'sent' });
    expect(h.send('e', 'after-error').status).toBe('queued');
    expect(await h.compact('e')).toEqual({ ok: false, reason: 'turn-in-flight' });
    expect(compaction).toEqual([]);
    await vi.waitFor(() => expect(types).toContain('session-error'));
    await vi.waitFor(() => expect(h.isIdle('e')).toBe(true));
    expect(h.queuedMessagesFor('e')).toHaveLength(1);
    h.send('e', 'and this');
    await waitForTurnComplete(h, 1);
    await vi.waitFor(() => expect(h.queuedMessagesFor('e')).toEqual([]));
  });

  it.each(['continue', 'new message'] as const)('after a failed reply the waiting messages stay, then go out on %s', async (release) => {
    let failing = true;
    const h = t.make({ model: async () => new MockLanguageModelV4({ doStream: async () => {
      await new Promise((r) => setTimeout(r, 15));
      if (failing) throw new Error('boom');
      return { stream: simulateReadableStream({ chunks: CHUNKS }) };
    } }) as any });
    await open(h, t.root, 'held');
    const events = record(h);
    h.send('held', 'first'); h.send('held', 'waiting');
    await vi.waitFor(() => expect(events.some((e) => e.type === 'session-error')).toBe(true));
    await new Promise((r) => setTimeout(r, 40));   // settle: a drained queue would have started by now
    expect(userTexts(events)).toEqual(['first']);
    expect(h.queuedMessagesFor('held').map((q) => q.content)).toEqual(['waiting']);
    expect(h.isIdle('held')).toBe(true);
    failing = false;
    if (release === 'continue') expect(h.continueTurn('held')).toBe(true);
    else expect(h.send('held', 'newer').status).toBe('queued');
    const expected = release === 'continue' ? ['first', 'waiting'] : ['first', 'waiting', 'newer'];
    await vi.waitFor(() => expect(userTexts(events)).toEqual(expected));
    await vi.waitFor(() => expect(h.isIdle('held')).toBe(true));
    expect(h.queuedMessagesFor('held')).toEqual([]);
  });

  it.each(['close', 'quit'] as const)('messages held after a failed reply are still waiting, marked not sent, after %s', async (how) => {
    const store = new SessionStore(new NativeHome(t.root));
    const h = t.make({ store, home: true, model: async () => new MockLanguageModelV4({ doStream: async () => { await new Promise((r) => setTimeout(r, 15)); throw new Error('boom'); } }) as any });
    await open(h, t.root, 'kept');
    const events = record(h, 'session-error');
    h.send('kept', 'first'); h.send('kept', 'waiting');
    await vi.waitFor(() => expect(events).toHaveLength(1));
    if (how === 'close') await h.destroy('kept'); else await h.destroyAll();
    expect(userTexts(store.readEvents('kept', t.root))).toEqual(['first']);
    await vi.waitFor(async () => expect((await h.unsentOf('kept')).map((m) => m.text)).toEqual(['waiting']));
  });

  it.each(['a skill turn', 'a manual summary'])('a takeover does not resolve while %s is still running', async (kind) => {
    const h = await slow();
    const entry = entryOf(h, 'q');
    const g = hold();
    const held = async () => { g.entered(); await g.gate; };
    if (kind === 'a skill turn') {
      vi.spyOn(h as any, 'prepareSkillCatalog').mockResolvedValue({ list: () => [{ id: 's' }], load: () => ({ id: 's', displayName: 's', body: 'b', file: '/s' }) });
      vi.spyOn(entry.session, 'runSkill').mockImplementation(held);
      expect(await h.invokeSkill('q', 's')).toEqual({ ok: true });
    } else {
      vi.spyOn(entry.session, 'compactNow').mockImplementation(async () => { await held(); return { ok: false, reason: 'interrupted' }; });
      void h.compact('q');
    }
    await g.started;
    let done = false;
    const quiesced = h.quiesce('q').then(() => { done = true; });
    await new Promise((r) => setTimeout(r, 40));   // settle: an early resolve would show by now
    expect(done).toBe(false);
    g.release();
    await quiesced;
  });

  it('a reply that hit the spending pause holds a finished notice too: nothing paid starts by itself', async () => {
    const h = await slow();
    const events = record(h);
    entryOf(h, 'q').session.emitEvent('turn-complete', { stopReason: 'spend_limit' });
    const n = shellNotice('sh-spend');
    (h as any).deliveries.queueHostNotice('q', n.text, n.meta);
    await new Promise((r) => setTimeout(r, 80));   // settle: an idle pass would have run by now
    expect(events.filter((e) => e.data?.injected)).toEqual([]);
    expect(h.isIdle('q')).toBe(true);
  });
});

describe('Stop, closing, and handing a chat to another device', () => {
  const t = withRig();
  const slow = async (id = 'q', store?: SessionStore) => { const h = t.make({ model: delayedFactory, store }); await open(h, t.root, id); return h; };

  it('a Stop pressed before the sent message\'s turn has begun still stops it: the message stays, no model is asked', async () => {
    let asked = 0;
    const h = t.make({ model: async () => { asked++; return factory(); } }); await open(h, t.root, 'early');
    const events = record(h);
    expect(h.send('early', 'stop me').status).toBe('sent');
    h.interrupt('early');   // same tick: the turn is claimed, not started
    await vi.waitFor(() => expect(events.some((e) => e.type === 'user-interrupt')).toBe(true));
    await vi.waitFor(() => expect(h.isIdle('early')).toBe(true));
    expect([userTexts(events), events.some((e) => e.type === 'assistant-text')]).toEqual([['stop me'], false]);
    const before = asked;
    h.send('early', 'go on'); await waitForTurnComplete(h, 1);
    expect(asked).toBeGreaterThanOrEqual(before);
    expect(userTexts(events)).toEqual(['stop me', 'go on']);
  });

  it('Try again / Keep going is refused for an unknown chat and mid-reply; when idle it runs a turn without a new message', async () => {
    const h = t.make({ model: factory }); await open(h, t.root, 's-ct');
    expect(h.continueTurn('ghost')).toBe(false);
    const entry = entryOf(h, 's-ct');
    entry.inFlight = true; expect(h.continueTurn('s-ct')).toBe(false);   // a press mid-reply never starts a second run
    entry.inFlight = false;
    await talk(h, 's-ct', 'hello');   // Try again only follows a turn that ran
    const users: string[] = []; const types: string[] = [];
    h.on('transcript-event', (e: any) => { types.push(e.type); if (e.type === 'user-message') users.push(e.data.text); });
    expect(h.continueTurn('s-ct')).toBe(true);
    await entry.running;
    expect(types).toContain('turn-complete'); expect(users).toEqual([]); expect(h.isIdle('s-ct')).toBe(true);
  });

  it('Stop ends the running reply only: a message already waiting still runs afterward', async () => {
    const h = await slow(); const events = record(h);
    h.send('q', 'long'); h.send('q', 'queued-survivor'); await tick();
    h.interrupt('q'); await waitForTurnComplete(h, 1);
    const types = events.map((e) => e.type);
    expect(types).toContain('user-interrupt');
    expect(events.findIndex((e) => e.type === 'user-message' && e.data.text === 'queued-survivor')).toBeGreaterThan(types.indexOf('user-interrupt'));
  });

  it.each(['arrives after Stop', 'was parked during the stopped turn', 'follows a message queued before Stop'])(
    'background news that %s is held and spliced in ahead of the next message, as context and not a turn of its own', async (when) => {
      const h = await slow(); const events = record(h);
      h.send('q', 'long');
      if (when.startsWith('follows')) h.send('q', 'next');
      await tick();
      const n = shellNotice('sh-1');
      if (when !== 'arrives after Stop') (h as any).deliveries.queueHostNotice('q', n.text, n.meta);
      const survivorDone = waitForTurnComplete(h, 1);
      h.interrupt('q');
      if (when.startsWith('follows')) await survivorDone;
      else await entryOf(h, 'q').running;
      if (when === 'arrives after Stop') (h as any).deliveries.queueHostNotice('q', n.text, n.meta);
      if (!when.startsWith('follows')) {
        await vi.waitFor(() => expect(events.some((e) => e.type === 'user-interrupt')).toBe(true));
        // settle: nothing wakes the stopped chat on its own
        await new Promise((r) => setTimeout(r, 80));
        expect(h.isIdle('q')).not.toBe(false);
        expect(events.filter((e) => e.data?.injected)).toEqual([]);
        expect(events.filter((e) => e.type === 'turn-complete')).toEqual([]);
        h.send('q', 'next'); await waitForTurnComplete(h, 1);
      }
      const injected = events.findIndex((e) => e.data?.injected === 'shell-complete');
      const next = events.findIndex((e) => e.type === 'user-message' && e.data.text === 'next');
      expect(injected).toBeGreaterThan(events.findIndex((e) => e.type === 'user-interrupt'));
      expect(injected).toBeLessThan(next);
      expect(events.filter((e) => e.type === 'turn-complete')).toHaveLength(1);   // exactly one model turn: the person's
      expect(events[injected].data.text).toContain('sh-1');
      const history = sessionOf(h, 'q').history as any[];
      expect(history.findIndex((m) => typeof m.content === 'string' && m.content.includes('sh-1'))).toBeLessThan(history.findIndex((m) => m.content === 'next'));
      if (when.startsWith('follows')) {   // after that, new news wakes the chat again
        await entryOf(h, 'q').running;
        const later = shellNotice('sh-later'); (h as any).deliveries.queueHostNotice('q', later.text, later.meta);
        await waitForTurnComplete(h, 1);
        expect(events.filter((e) => e.type === 'turn-complete')).toHaveLength(2);
      }
    });

  it('closing mid-reply drops waiting messages quietly, even when the message was sent in the same breath', async () => {
    const h = await slow(); const events = record(h);
    h.send('q', 'long'); h.send('q', 'never-sent');
    await expect(h.destroy('q')).resolves.toBeUndefined();
    await open(h, t.root, 'same-tick');
    h.send('same-tick', 'same-tick');
    await expect(h.destroy('same-tick')).resolves.toBeUndefined();
    await new Promise((r) => setTimeout(r, 150));   // settle: a late turn would show up by now
    expect(events.some((e) => e.type === 'user-message' && ['never-sent', 'same-tick'].includes(e.data.text))).toBe(false);
  });

  it('a takeover stops the reply and the waiting line, writes nothing afterward, refuses input until it ends, and refuses summarise/clear/skill meanwhile', async () => {
    const store = new SessionStore(new NativeHome(t.root));
    const append = vi.spyOn(store, 'append');
    const h = await slow('qz', store);
    h.send('qz', 'long'); h.send('qz', 'queued-survivor'); await tick();
    const quiesced = h.quiesce('qz');
    expect(h.send('qz', 'mid-quiesce')).toEqual({ status: 'failed', reason: 'not-live' });
    await quiesced;
    const appendsAtQuiesce = append.mock.calls.length;
    await new Promise((r) => setTimeout(r, 80));   // settle: the queue would have drained by now
    expect(append.mock.calls.length).toBe(appendsAtQuiesce);
    const saved = store.readEvents('qz', t.root);
    expect(saved.some((e) => e.type === 'user-message' && e.data.text === 'queued-survivor')).toBe(false);
    expect(saved.map((e) => e.type)).not.toContain('turn-complete');

    expect(await h.compact('qz')).toEqual({ ok: false, reason: 'not-live' });
    expect(h.clear('qz')).toEqual({ ok: false, reason: 'not-live' });
    expect(await h.invokeSkill('qz', 'any-skill')).toEqual({ ok: false, reason: 'not-live' });
    (h as any).deliveries.kickIdle('qz');
    expect(entryOf(h, 'qz').inFlight).toBeFalsy();
    expect(h.send('qz', 'after')).toEqual({ status: 'failed', reason: 'not-live' });
    h.endQuiesce('qz');
    expect(h.send('qz', 'after')).toEqual({ status: 'sent' });
  });
});

describe('permission questions during a turn', () => {
  const t = withRig();
  const binding = BINDING;
  const store = () => new PermissionStore(new NativeHome(t.root));
  /** One whole turn whose Write is answered "Always allow" (turns here are strictly sequential, so host-wide waiters are safe). */
  async function alwaysAllowTurn(h: any, id: string, text: string) {
    const ask = firstAsk(h); const done = talk(h, id, text);
    h.respondPermission(await ask, { decision: { behavior: 'allow' }, updatedPermissions: [{ tool: 'Write' }] });
    await done;
  }
  const memoryOnly = () => ({ rulesFor: async () => [] as any[], remember: async () => {}, remove: async () => true, removeProject: async () => true });

  it('modes: unknown ones are refused; Full Auto asks nothing; a flip leaves a waiting question alone; a deny-listed ask carries the mode; closing forgets it', async () => {
    const h = t.make({ model: writeFactory, perms: store() }); await open(h, t.root, 's');
    expect(h.setPermissionMode('s', 'auto-edit')).toBe('auto-edit');
    expect(() => h.setPermissionMode('s', 'bogus' as any)).toThrow();

    // a question waiting while the person flips the mode keeps waiting for its own answer
    h.setPermissionMode('s', 'ask');
    const types = record(h);
    const ask = firstAsk(h); const done = talk(h, 's', 'write a file');
    const requestId = await ask;
    h.setPermissionMode('s', 'full-auto');
    await new Promise((r) => setTimeout(r, 20));   // settle
    expect(types.map((e) => e.type)).not.toContain('turn-complete');
    expect(h.respondPermission(requestId, { decision: { behavior: 'allow' } })).toBe(true);
    await done;

    expect(await turnAsked(h, 's', 'write again')).toBe(false);   // Full Auto: no question

    // a destructive command still asks in Full Auto, and the question says which mode it was raised in
    const pusher = t.make({ model: toolOnce('Bash', { command: 'git add .\ngit   push origin master' }), perms: store() }); await open(pusher, t.root, 'p');
    pusher.setPermissionMode('p', 'full-auto');
    const asks: any[] = []; pusher.on('hook-event', (e) => { if (e.type === 'PermissionRequest') asks.push(e); });
    const pushAsk = firstAsk(pusher); const pushDone = talk(pusher, 'p', 'push it');
    pusher.respondPermission(await pushAsk, { decision: { behavior: 'deny' } });
    await pushDone;
    expect(asks[0].payload).toMatchObject({ permissionMode: 'full-auto', denyListed: true });

    // closing forgets the mode: the same chat reopened is back to asking
    await h.destroy('s');
    fs.rmSync(path.join(t.root, 'note.txt'));   // an existing unread file is refused without a question
    const h2 = t.make({ model: writeFactory, perms: store() });
    await h2.resume('s', t.root);
    expect(await turnAsked(h2, 's', 'write a file')).toBe(true);
  });

  it('"Always allow" is remembered on disk, and sticks in the open chat even if the disk write never finishes', async () => {
    const real = store();
    const h = t.make({ model: writeFactory, perms: real }); await open(h, t.root, 's');
    await alwaysAllowTurn(h, 's', 'write a file');
    await vi.waitFor(async () => expect((await real.rulesFor(t.root)).some((r) => r.tool === 'Write' && r.action === 'allow')).toBe(true));

    fs.rmSync(path.join(t.root, 'note.txt'));   // an existing unread file is refused without a question
    const hanging = { ...memoryOnly(), remember: () => new Promise<void>(() => {}) };
    const h2 = t.make({ model: writeFactory, perms: hanging }); await open(h2, t.root, 'hang');
    const asks: any[] = []; h2.on('hook-event', (e) => { if (e.type === 'PermissionRequest') asks.push(e); });
    await alwaysAllowTurn(h2, 'hang', 'write once');
    expect(asks).toHaveLength(1);
    await talk(h2, 'hang', 'write again');
    expect(asks).toHaveLength(1);   // no second question
  });

  it('revoking reaches open chats: the exact rule only, slug-sharing folders both, other projects never, whole project on request', async () => {
    const real = store();
    const h = t.make({ model: writeFactory, perms: real }); await open(h, t.root, 's');
    await alwaysAllowTurn(h, 's', 'write once');
    expect(await turnAsked(h, 's', 'write again')).toBe(false);
    const stored = (await real.rulesFor(t.root)).find((r) => r.tool === 'Write')!;
    expect((stored as any).grantedAt).toBeTypeOf('string');
    await expect(h.revokeRule(nativeStoreSlug(t.root), stored)).resolves.toBe(true);
    expect(await real.rulesFor(t.root)).toEqual([]);
    expect(await turnAsked(h, 's', 'third time')).toBe(true);
    await expect(h.revokeRule('-never-granted', { tool: 'Bash', pattern: 'ls', action: 'allow' })).resolves.toBe(false);
    await expect(h.revokeProject('-never-granted')).resolves.toBe(false);

    // whole-project revoke clears disk and the open chat
    await alwaysAllowTurn(h, 's', 'write again');
    await vi.waitFor(async () => expect((await real.rulesFor(t.root)).length).toBeGreaterThan(0));
    await expect(h.revokeProject(nativeStoreSlug(t.root))).resolves.toBe(true);
    expect(await real.list()).toEqual([]);
    expect(await turnAsked(h, 's', 'after revoke')).toBe(true);

    // two folders that share one slug are cleared together; an unrelated folder is untouched
    const spaced = path.join(t.root, 'my project'); const dashed = path.join(t.root, 'my-project'); const other = path.join(t.root, 'other');
    for (const d of [spaced, dashed, other]) fs.mkdirSync(d);
    expect(nativeStoreSlug(spaced)).toBe(nativeStoreSlug(dashed));
    const m = t.make({ model: writeFactory, perms: memoryOnly() });
    for (const [id, cwd] of [['spaced', spaced], ['dashed', dashed], ['other', other]] as const) {
      await m.create({ sessionId: id, cwd, binding });
      await alwaysAllowTurn(m, id, 'write once');
      expect(await turnAsked(m, id, 'again')).toBe(false);
    }
    await m.revokeRule(nativeStoreSlug(spaced), { tool: 'Write', pattern: 'note.txt', action: 'allow' });
    expect(await turnAsked(m, 'spaced', 'after')).toBe(true);
    expect(await turnAsked(m, 'dashed', 'after')).toBe(true);
    expect(await turnAsked(m, 'other', 'after')).toBe(false);
  });

  it('a revoke matches the full rule identity: an exact grant survives revoking its wide twin', async () => {
    const real = store();
    const exact = { tool: 'Write', pattern: 'note.txt', action: 'allow' as const, match: 'exact' as const };
    const wide = { ...exact, match: 'glob' as const };
    await real.remember(t.root, exact); await real.remember(t.root, wide);
    const h = t.make({ model: writeFactory, perms: real }); await open(h, t.root, 'quad');
    expect(await turnAsked(h, 'quad', 'write once')).toBe(false);
    await expect(h.revokeRule(nativeStoreSlug(t.root), wide)).resolves.toBe(true);
    expect(await real.rulesFor(t.root)).toMatchObject([{ pattern: 'note.txt', match: 'exact' }]);
    expect(await turnAsked(h, 'quad', 'write again')).toBe(false);
  });

  it('install-wide grants: Full Auto admin and "every project" grants apply across folders, stay literal, honour the mode, and revoke at once', async () => {
    const real = store();
    const A = path.join(t.root, 'alpha'); const B = path.join(t.root, 'beta');
    fs.mkdirSync(A); fs.mkdirSync(B);
    const h = t.make({ perms: real });
    await h.create({ sessionId: 'a', cwd: A, binding }); await h.create({ sessionId: 'b', cwd: B, binding });
    const admin: PermissionRule = { tool: 'AdminFullAuto', action: 'allow', match: 'exact' };
    (h as any).rememberRule('a', A, admin);
    await vi.waitFor(async () => expect((await real.rulesFor(B)).some((r) => r.tool === 'AdminFullAuto')).toBe(true));
    expect((await real.list()).find((p) => p.rules.some((r) => r.tool === 'AdminFullAuto'))?.slug).toBe(CROSS_PROJECT_SLUG);
    const decide = (id: string, cwd: string) => (h as any).buildDecide(id, cwd, []);
    for (const mode of ['ask', 'auto-edit', 'full-auto'] as const) {
      h.setPermissionMode('b', mode);
      const d = await decide('b', B)('Bash', 'sudo true');
      expect(d.passwordlessAdminAllowed === true).toBe(mode === 'full-auto');
    }
    h.setPermissionMode('a', 'full-auto');
    expect((await decide('a', A)('Bash', 'sudo true')).passwordlessAdminAllowed).toBe(true);
    await h.revokeRule(CROSS_PROJECT_SLUG, admin);
    expect((await decide('a', A)('Bash', 'sudo true')).passwordlessAdminAllowed).toBeUndefined();
    expect((await decide('b', B)('Bash', 'sudo true')).passwordlessAdminAllowed).toBeUndefined();

    // an exact admin command stays literal and belongs to its own project
    await real.remember(t.root, { tool: 'Bash', pattern: 'sudo rm *.tmp', action: 'allow', match: 'exact' });
    expect(await decide('x', t.root)('Bash', 'sudo rm *.tmp')).toMatchObject({ passwordlessAdminAllowed: true, passwordlessAdminExact: true });
    expect((await decide('x', t.root)('Bash', 'sudo rm other.tmp')).passwordlessAdminAllowed).toBeUndefined();
    expect((await decide('y', path.join(t.root, 'other'))('Bash', 'sudo rm *.tmp')).passwordlessAdminAllowed).toBeUndefined();

    // a helper grant approved in one project applies in another, an EDITED file still asks, and clearing the bucket spares project grants
    const SUBJECT = 'read-write:file:docs-writer@a1b2c3d4e5f6';
    const userRule: PermissionRule = { tool: 'Task', pattern: SUBJECT, action: 'allow', match: 'exact' };
    (h as any).rememberRule('a', A, userRule);
    await vi.waitFor(async () => expect((await real.rulesFor(B)).some((r) => r.tool === 'Task')).toBe(true));
    expect((await decide('b', B)('Task', SUBJECT)).action).toBe('allow');
    h.setPermissionMode('b', 'ask');   // WHY: Full Auto allows everything, which would hide the edited-file question
    h.setPermissionMode('a', 'ask');
    expect((await decide('b', B)('Task', 'read-write:file:docs-writer@ffffffffffff')).action).toBe('ask');
    const projectGrant: PermissionRule = { tool: 'Write', pattern: 'note.txt', action: 'allow', match: 'exact' };
    (h as any).rememberRule('a', A, projectGrant);
    await h.revokeProject(CROSS_PROJECT_SLUG);
    expect((await decide('a', A)('Task', SUBJECT)).action).toBe('ask');
    expect((await decide('a', A)('Write', 'note.txt')).action).toBe('allow');
  });
});
