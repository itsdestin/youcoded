// A chat's life through the real NativeSessionHost: open, talk, close mid-reply, reopen after a restart, and the
// bookkeeping that must stay true around it (saved history, tool connections, model references, certification of
// what was saved), then which model a chat runs on and everything that follows (window size, capabilities, cost,
// switching to a smaller model, the "what the assistant was given" record). Permission/queue/Stop turns are in
// native-host-control, helper turns in native-host-helpers, private-reasoning reopen in native-host-reopen.
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs'; import * as path from 'path';
import fsModule from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { NativeHome } from '../src/main/native-home';
import { SessionStore } from '../src/main/harness/session-store';
import { NativeSessionHost } from '../src/main/harness/native-session-host';
import { TRANSCRIPT_UNREADABLE_MESSAGE } from '../src/main/harness/chat-history';
import { NOTIFY_INSTRUCTION } from '../src/shared/notify-user';
import { SpecialistCatalog } from '../src/main/harness/specialists/catalog';
import { nativeStoreSlug } from '../src/main/slug-encoding';
import { looseData } from '../src/shared/transcript-event-types';
import { sizesOf, growth } from './helpers/leak-probe';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { stream, textChunks, finishChunk } from './helpers/scripted-model';
import { PermissionModeStore } from '../src/main/harness/permission-mode-store';
import { ContextSizeStore } from '../src/main/harness/context-size-store';
import type { ContextMode } from '../src/shared/context-preferences';
import { HOSTED_MAX_CONCURRENT_SPECIALISTS } from '../src/main/harness/specialists/limits';
import { ModelCatalog } from '../src/main/providers/model-catalog';
import { FAKE_SUMMARY } from './helpers/harness-fakes';
import { record } from './helpers/native-host';
import {
  BINDING, withRig, open, talk, entryOf, sessionOf, delayedFactory, factory, waitForTurnComplete, waitForEvent, gate,
} from './helpers/native-host';

describe('a chat from open to reopen', () => {
  const t = withRig();

  it('saves what was said, reads it back every way, and reopens in a fresh app with its memory and settings', async () => {
    const catalog = { list: () => [{ id: 'project-skill', description: 'Project skill' }], load: vi.fn() };
    const discover = vi.fn(async () => catalog);
    let preference = 14;
    const h = t.make({ skills: discover, catalog: new SpecialistCatalog({ claudeUserDir: null }), stepGuard: () => preference });
    const seen: any[] = []; h.on('transcript-event', (e) => seen.push(e));
    await open(h, t.root, 's-1');
    // Skills are looked for before the session exists, so the first turn already knows them.
    expect(discover).toHaveBeenCalledWith(t.root);
    expect(sessionOf(h, 's-1').opts.skillCatalog).toBe(catalog);
    await talk(h, 's-1', 'hello');

    const history = (await h.getHistoryAsync('s-1'))!;
    expect(history.map((e) => e.type)).toEqual(['user-message', 'assistant-text', 'turn-complete']);
    expect(looseData(history[1]).text).toBe('Hi there');
    expect(seen.map((e) => e.type)).toContain('turn-complete');
    // The page/async readers used by the screens answer exactly what the sync form does.
    expect(await h.getHistoryAsync('s-1')).toEqual(history);
    expect(await h.getHistoryPageAsync('s-1', 2)).toEqual({ events: history.slice(0, 2), nextIndex: null, hasMore: false });
    expect(h.isLive('s-1')).toBe(true);
    expect((await h.listAsync())[0]).toMatchObject({ sessionId: 's-1', provider: 'native' });
    for (const gone of ['nope']) {
      expect((await h.getHistoryAsync(gone))).toBeNull(); expect(await h.getHistoryAsync(gone)).toBeNull();
      expect(await h.getHistoryPageAsync(gone, null)).toBeNull(); expect(h.isLive(gone)).toBe(false);
    }
    // The step limit is stamped once at creation: a later preference change does not touch a reopened chat.
    expect(sessionOf(h, 's-1').opts.harness.limits.maxSteps).toBe(14);
    await h.destroy('s-1');
    preference = 99;

    const h2 = t.make({ skills: discover, stepGuard: () => preference });
    expect(await h2.resume('s-1', t.root)).toBe(true);
    expect(discover).toHaveBeenCalledTimes(2);
    expect(sessionOf(h2, 's-1').opts.harness.limits.maxSteps).toBe(14);
    expect((await h2.getHistoryAsync('s-1'))!.length).toBe(3);
    await talk(h2, 's-1', 'again');
    expect((await h2.getHistoryAsync('s-1'))!.length).toBe(6);

    // Older chats saved with no (or a garbled) limit reopen with none.
    const store = new SessionStore(new NativeHome(t.root));
    const base = { v: 1 as const, harnessId: 'assistant', binding: BINDING, cwd: t.root, createdAt: Date.now() };
    await store.create({ ...base, sessionId: 'old' });
    await new NativeHome(t.root).appendSessionLine(nativeStoreSlug(t.root), 'bad', { ...base, sessionId: 'bad', stepGuard: 'oops' });
    for (const id of ['old', 'bad']) {
      const h3 = t.make({ stepGuard: () => 77 });
      expect(await h3.resume(id, t.root)).toBe(true);
      expect(sessionOf(h3, id).opts.harness.limits.maxSteps).toBeUndefined();
    }
  });

  it('reopens on the model the person picked at reopen time, else on the one it was saved with', async () => {
    const h = t.make();
    await h.create({ sessionId: 'a', cwd: t.root, binding: { providerId: 'ulid-A', modelId: 'model-A' } });
    await h.create({ sessionId: 'b', cwd: t.root, binding: { providerId: 'openrouter', modelId: 'header-model' } });
    await h.destroy('a'); await h.destroy('b');
    const h2 = t.make();
    // The override must be in place before anything asks which model to load.
    await h2.resume('a', t.root, { providerId: 'local', modelId: 'model-B' });
    expect(h2.modelForSession('a')).toBe('model-B');
    expect(h2.getBinding('a')).toEqual({ providerId: 'local', modelId: 'model-B' });
    await h2.resume('b', t.root);
    expect(h2.modelForSession('b')).toBe('header-model');
    // Only a chat on the local engine names a model for the open-time load.
    const typed = t.make({ providerType: async (b) => (b.providerId === 'local' ? 'local-engine' : 'openrouter') });
    await typed.create({ sessionId: 'loc', cwd: t.root, binding: { providerId: 'local', modelId: 'Qwen-9B' } });
    await typed.create({ sessionId: 'cloud', cwd: t.root, binding: { providerId: 'or', modelId: 'gpt' } });
    expect(await typed.localModelForSession('loc')).toBe('Qwen-9B');
    expect(await typed.localModelForSession('cloud')).toBeNull();
    expect(await typed.localModelForSession('not-live')).toBeNull();
    // Specialist (helper) chats only re-enter through the helper path, never as a root chat.
    expect(h.modelForSession('nope')).toBeNull();
  });

  it('refuses typing while the chat is still opening, then accepts a fresh submission; ended or failed chats say so plainly', async () => {
    const h = t.make();
    const creating = h.create({ sessionId: 'warm', cwd: t.root, binding: BINDING });
    // WHY: an early send must stay a draft on screen — acknowledging it into a hidden queue would lose it on a failed start.
    for (let i = 0; i < 11; i++) expect(h.send('warm', `m${i}`)).toEqual({ status: 'failed', reason: 'initializing' });
    expect(h.queuedMessageIds('warm')).toEqual([]);
    expect(h.removeQueued('warm', 'unaccepted')).toBe(false);
    expect(h.sendQueuedNow('warm', 'unaccepted')).toBe(false);
    await creating; await h.drain('warm');
    expect((await h.getHistoryAsync('warm'))).toEqual([]);
    expect(h.queuedMessagesFor('warm')).toEqual([]);
    expect(h.send('warm', 'keep as a draft')).toEqual({ status: 'sent' });
    await waitForTurnComplete(h, 1); await entryOf(h, 'warm').running; await h.drain('warm');
    expect((await h.getHistoryAsync('warm'))!.filter((e) => e.type === 'user-message').map((e) => e.data.text)).toEqual(['keep as a draft']);

    await h.destroy('warm');
    for (const id of ['warm', 'never-existed']) expect(h.send(id, 'x')).toEqual({ status: 'failed', reason: 'not-live' });

    const store = new SessionStore(new NativeHome(t.root));
    vi.spyOn(store, 'create').mockRejectedValue(new Error('disk is full'));
    const doomed = t.make({ store });
    const failing = doomed.create({ sessionId: 'doomed', cwd: t.root, binding: BINDING });
    expect(doomed.send('doomed', 'unsent draft')).toEqual({ status: 'failed', reason: 'initializing' });
    await expect(failing).rejects.toThrow();
    expect(doomed.send('doomed', 'again')).toEqual({ status: 'failed', reason: 'not-live' });
  });

  it('refuses to reopen a chat it cannot read, rides out a brief file lock, and never shows an empty page for an unreadable one', async () => {
    const h = t.make();
    await open(h, t.root); await talk(h, 's-1', 'hello'); await h.destroyAll();

    const store2 = new SessionStore(new NativeHome(t.root));
    const busy = () => Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    vi.spyOn(store2, 'readEventsAsync').mockRejectedValue(busy());
    const refused = t.make({ store: store2 });
    await expect(refused.resume('s-1', t.root)).rejects.toThrow(TRANSCRIPT_UNREADABLE_MESSAGE);
    expect(refused.isNative('s-1')).toBe(false);   // nothing half-started

    // The FIRST read of the saved file (sync or async) fails like a Windows sharing lock; resume must use the retrying read.
    const realAsync = fs.promises.readFile; const realSync = fsModule.readFileSync;
    let locked = 1;
    const isSession = (f: any) => String(f).endsWith('s-1.jsonl');
    vi.spyOn(fs.promises, 'readFile').mockImplementation((async (f: any, ...r: any[]) => { if (isSession(f) && locked-- > 0) throw busy(); return (realAsync as any)(f, ...r); }) as any);
    vi.spyOn(fsModule, 'readFileSync').mockImplementation(((f: any, ...r: any[]) => { if (isSession(f) && locked-- > 0) throw busy(); return (realSync as any)(f, ...r); }) as any);
    syncBuiltinESMExports();
    const h2 = t.make();
    try {
      expect(await h2.resume('s-1', t.root)).toBe(true);
      expect(locked).toBeLessThan(0);   // the lock really was hit
    } finally { vi.restoreAllMocks(); syncBuiltinESMExports(); }
    expect((await h2.getHistoryAsync('s-1'))!.length).toBe(3);   // with its memory, not an empty one

    const spy = vi.spyOn((h2 as any).store, 'readPageAsync').mockRejectedValue(busy());
    await expect(h2.getHistoryPageAsync('s-1', null)).rejects.toThrow('EBUSY');
    spy.mockRestore();
    expect(await h2.getHistoryPageAsync('s-1', null)).not.toBeNull();
  });

  it('keeps one writer per chat: closing mid-reply leaves a clean prefix, reopening a live id retires the old writer, and a failed save does not stop later ones', async () => {
    const store = new SessionStore(new NativeHome(t.root));
    const appends: string[] = [];
    const real = store.append.bind(store);
    let hiccup = false;
    vi.spyOn(store, 'append').mockImplementation(async (cwd, event) => {
      appends.push(event.type);
      if (hiccup && event.type === 'user-message') { hiccup = false; throw new Error('disk hiccup'); }
      return real(cwd, event);
    });
    const h = t.make({ store, model: delayedFactory });
    const gotDelta = waitForEvent(h, (e) => e.type === 'assistant-text');
    await open(h, t.root, 's-mid');
    expect(h.send('s-mid', 'hi')).toEqual({ status: 'sent' });
    await gotDelta;
    await expect(h.destroy('s-mid')).resolves.toBeUndefined();
    // A coherent prefix: no torn turn, no premature turn-complete.
    expect(store.readEvents('s-mid', t.root).map((e) => e.type)).toEqual(['user-message', 'assistant-text']);

    // Reopening an id that is still live must end the old session first, or two writers interleave one file.
    const gotDelta2 = waitForEvent(h, (e) => e.type === 'assistant-text');
    await h.resume('s-mid', t.root);
    h.send('s-mid', 'again'); await gotDelta2;
    expect(await h.resume('s-mid', t.root)).toBe(true);
    const settled = appends.length;
    // settle: a retired session that kept writing would do so within a tick
    await new Promise((r) => setTimeout(r, 120));
    expect(appends).toHaveLength(settled);   // the retired session wrote nothing more

    hiccup = true;
    await open(h, t.root, 's-f');
    await talk(h, 's-f', 'hello');
    expect(hiccup).toBe(false);
    expect((await h.getHistoryAsync('s-f'))!.map((e) => e.type)).toContain('turn-complete');   // the chain kept going

    // Closed while its header was still being read: the reopen is cancelled, not wired up.
    await h.destroy('s-f');
    const read = store.readHeaderAsync.bind(store); const held = gate();
    const probe = vi.spyOn(store, 'readHeaderAsync').mockImplementation(async (...a) => { await held.promise; return read(...a); });
    const outcome = h.resume('s-f', t.root).then(() => 'opened', () => 'cancelled');
    await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
    await h.destroy('s-f'); held.resolve();
    expect(await outcome).toBe('cancelled');
    expect(h.isNative('s-f')).toBe(false);
  });

  describe('certifying what was saved before a hand-off', () => {
    const fakeChild = () => {
      const child = new EventEmitter() as any;
      child.binding = { modelId: 'm' }; child.interrupt = vi.fn(); child.destroy = () => child.removeAllListeners();
      return child;
    };
    const userEvent = (sessionId: string, uuid: string, text: string) => ({ sessionId, type: 'user-message', uuid, timestamp: Date.now(), data: { text } });

    it.each(['append', 'dispose'])('refuses to certify when a %s failed, even though the close itself succeeded', async (what) => {
      const store = new SessionStore(new NativeHome(t.root));
      const append = store.append.bind(store);
      let failed = false;
      if (what === 'append') vi.spyOn(store, 'append').mockImplementation(async (cwd, e) => { if (!failed) { failed = true; throw new Error('disk unavailable'); } return append(cwd, e); });
      else vi.spyOn(store, 'dispose').mockRejectedValueOnce(new Error('dispose failed'));
      const h = t.make({ store });
      await open(h, t.root);
      const captured = h.captureHandoffWriter('s-1');
      expect(captured?.transcriptPath).toBe(store.transcriptPath('s-1', t.root));
      expect(captured?.persisted()).toBe(false);   // not certifiable while still open
      if (what === 'append') { await talk(h, 's-1', 'hello'); await h.destroy('s-1'); expect(failed).toBe(true); }
      else {
        // A failed stream disposal still removes the live entry and releases the model, so nothing lingers.
        const release = vi.spyOn(h as any, 'releaseModel');
        await expect(h.destroy('s-1')).rejects.toThrow('dispose failed');
        expect((h as any).live.has('s-1')).toBe(false);
        expect(release).toHaveBeenCalled();
      }
      expect(captured?.persisted()).toBe(false);
    });

    it.each(['live', 'completed'])('a %s helper whose own save failed blocks the parent certificate without wedging parent saves; a new generation starts clean', async (phase) => {
      const store = new SessionStore(new NativeHome(t.root));
      const append = store.append.bind(store);
      let parentAppended = false;
      vi.spyOn(store, 'append').mockImplementation(async (cwd, e) => {
        if (e.sessionId === 'child-1') throw new Error('child disk failure');
        if (e.sessionId === 'root-1') parentAppended = true;
        return append(cwd, e);
      });
      const h = t.make({ store });
      await open(h, t.root, 'root-1');
      const captured = h.captureHandoffWriter('root-1');
      const child = fakeChild();
      (h as any).wireChildLive('root-1', 'child-1', t.root, child, BINDING, 'tc-1');
      child.emit('transcript-event', userEvent('child-1', 'child-u', 'child'));
      await h.drain('child-1');
      if (phase === 'completed') await h.destroy('child-1');
      sessionOf(h, 'root-1').emit('transcript-event', userEvent('root-1', 'root-u', 'parent'));
      await h.drain('root-1');
      expect(parentAppended).toBe(true);
      await h.destroy('root-1');
      expect(captured?.persisted()).toBe(false);
      await open(h, t.root, 'root-1');
      const fresh = h.captureHandoffWriter('root-1');
      await h.destroy('root-1');
      expect(fresh?.persisted()).toBe(true);
    });

    it('two overlapping closes dispose once and certify only the generation that was captured', async () => {
      const store = new SessionStore(new NativeHome(t.root));
      const dispose = vi.spyOn(store, 'dispose');
      const h = t.make({ store });
      await open(h, t.root);
      const captured = h.captureHandoffWriter('s-1');
      await Promise.all([h.destroy('s-1'), h.destroy('s-1')]);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(captured?.persisted()).toBe(true);
    });
  });

  it('gives back its tool connections exactly once per generation, and still opens when the connection pool breaks', async () => {
    const lease = (servers: any[], release = vi.fn(async () => {})) => ({ servers, release });
    const server = (id: string) => ({ id, label: id, tools: [], call: async () => ({ text: 'ok', isError: false }) });
    const releaseA = vi.fn(async () => {}); const releaseB = vi.fn(async () => {});
    const leases = [lease([server('a')], releaseA), lease([server('b')], releaseB)];
    let n = 0;
    const acquire = vi.fn(async (_id: string) => leases[n++]);
    const destroyAll = vi.fn(async () => {});
    const h = t.make({ mcp: { destroyAll, acquire } });
    await open(h, t.root);
    expect(acquire).toHaveBeenCalledWith('s-1');
    expect(sessionOf(h, 's-1').opts.mcpServers).toBe(leases[0].servers);
    await talk(h, 's-1', 'hello');
    await h.destroy('s-1');
    expect(releaseA).toHaveBeenCalledTimes(1); expect(releaseB).not.toHaveBeenCalled();
    await h.resume('s-1', t.root);                     // a reopen takes a FRESH lease
    expect(sessionOf(h, 's-1').opts.mcpServers).toBe(leases[1].servers);
    await h.destroy('s-1');
    expect(releaseB).toHaveBeenCalledTimes(1); expect(releaseA).toHaveBeenCalledTimes(1);
    await h.destroyAll();
    expect(destroyAll).toHaveBeenCalledTimes(1);       // quitting also tears down the pool

    // A broken registry must not stop a chat from opening.
    const broken = t.make({ mcp: { destroyAll, acquire: async () => { throw new Error('registry file corrupt'); } } });
    await expect(open(broken, t.root, 's-2')).resolves.toBeUndefined();
    expect(sessionOf(broken, 's-2').opts.mcpServers).toBeUndefined();
    await expect(t.make().destroyAll()).resolves.toBeUndefined();   // and no pool at all is fine

    // A start that fails after the connections were taken still gives them back.
    const release = vi.fn(async () => {});
    const store = new SessionStore(new NativeHome(t.root));
    vi.spyOn(store, 'create').mockRejectedValue(new Error('boom'));
    const leaky = t.make({ store, mcp: { destroyAll, acquire: async () => lease([], release) } });
    await expect(open(leaky, t.root, 's-3')).rejects.toThrow('boom');
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
    expect(leaky.isNative('s-3')).toBe(false);
  });

  it('opens history without waiting for slow tools, and holds a saved helper report until the person speaks', async () => {
    let finish!: (v: any) => void;
    const acquire = vi.fn(() => new Promise<any>((resolve) => { finish = resolve; }));
    const model = vi.fn(factory);
    const h = t.make({ model, mcp: { destroyAll: async () => {}, acquire }, home: true });
    let opened = false;
    const opening = open(h, t.root, 'slow').then(() => { opened = true; });
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce());
    expect(h.send('slow', 'keep this draft', ['/tmp/x.png'])).toMatchObject({ status: 'failed', reason: 'initializing' });
    await vi.waitFor(() => expect(opened).toBe(true));
    expect(h.startupStateFor('slow')?.phase).toBe('connecting');
    expect(h.queuedMessagesFor('slow')).toEqual([]);
    expect(model).not.toHaveBeenCalled();
    finish({ servers: [], release: async () => {} }); await opening;
    await h.destroy('slow');

    // A report recovered at reopen waits for the user even while tools are still connecting.
    const { seedRecord, ledgerOf, rowOf } = await import('./helpers/native-host');
    await seedRecord(h, t.root, 'slow', {});
    const h2 = t.make({ model, home: true, mcp: { destroyAll: async () => {}, acquire: () => new Promise((r) => { finish = r; }) } });
    const claim = vi.spyOn(ledgerOf(h2), 'claimUndelivered');
    await h2.resume('slow', t.root);
    await new Promise<void>((r) => setImmediate(r));
    expect(claim).not.toHaveBeenCalled();
    finish({ servers: [], release: async () => {} });
    // settle: negative — the model must not run for a resumed session that has not been sent a message.
    await new Promise((r) => setTimeout(r, 50));
    expect(model).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(h2.send('slow', 'continue').status).toBe('sent'));
    await entryOf(h2, 'slow').running;
    await vi.waitFor(() => expect(rowOf(h2, t.root, 'slow', 'done-child').delivered).toBe(true));
    expect(model).toHaveBeenCalledOnce();
  });

  it('counts which chats use a model and lets it go only when the last one leaves, including on a swap', async () => {
    const released: string[] = [];
    const h = t.make();
    h.setModelReleasedHandler((id) => released.push(id));
    await h.create({ sessionId: 'a', cwd: t.root, binding: { providerId: 'local', modelId: 'M1' } });
    await h.create({ sessionId: 'b', cwd: t.root, binding: { providerId: 'local', modelId: 'M1' } });
    expect(h.sessionsForModel('M1').sort()).toEqual(['a', 'b']);
    await h.destroy('a');
    expect(released).toEqual([]); expect(h.sessionsForModel('M1')).toEqual(['b']);
    await h.setBinding('b', { providerId: 'local', modelId: 'NEW' });
    expect(released).toEqual(['M1']);                    // b was M1's last user
    expect(h.modelForSession('b')).toBe('NEW'); expect(h.sessionsForModel('NEW')).toEqual(['b']);
    await h.destroy('b');
    expect(released).toEqual(['M1', 'NEW']);
  });

  it('50 chats opened, given a waiting report, and closed leave nothing behind; every prompt gets a precomputed git snapshot', async () => {
    const h = t.make({ model: async () => new MockLanguageModelV4({}) as any, home: true });
    const before = sizesOf('host', h as any);
    for (let i = 0; i < 50; i++) {
      await open(h, t.root, `chat-${i}`);
      (h as any).deliveries.pendingDeliveryParents.add(`chat-${i}`);
      await h.destroy(`chat-${i}`);
    }
    const grew = growth(before, sizesOf('host', h as any));
    expect(grew['host.modeFor'] ?? 0).toBeLessThanOrEqual(50);
    delete grew['host.modeFor'];
    expect(grew).toEqual({});
    // Source guard: the host must hand the prompt builder a git snapshot read off the main thread.
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'harness', 'native-session-host.ts'), 'utf8');
    const calls = [...src.matchAll(/assembleSystemPrompt(?:Parts)?\(/g)];
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const m of calls) expect(src.slice(m.index!, m.index! + 400)).toMatch(/\bgitSnapshot\b/);
  });
});

const typeOf = async (b: any) => (b.providerId === 'local' ? 'local-engine' : 'openrouter');
const summaryModel = () => new MockLanguageModelV4({ doStream: async () => ({ stream: simulateReadableStream({ chunks: [
  { type: 'stream-start', warnings: [] }, ...textChunks('t', FAKE_SUMMARY), finishChunk('stop', 40_000, 100),
] as any }) }) }) as any;
describe('what the model can see and do, per model', () => {
  const t = withRig();
  const profileOf = (h: any, id: string) => sessionOf(h, id).profile;

  it('a small local model gets a simpler, stricter setup, and swapping to a cloud model restores the full one', async () => {
    const context = async (b: any) => ({ contextLength: b.providerId === 'local' ? 8192 : 200_000, totalSlots: null });
    const h = t.make({ context, providerType: typeOf });
    await h.create({ sessionId: 's', cwd: t.root, binding: { providerId: 'local', modelId: 'mystery-3b' } });
    expect(profileOf(h, 's')).toMatchObject({ maxToolPresentation: 'simplified', promptVariant: 'local-small', doomLoopThreshold: 2 });
    await h.setBinding('s', { providerId: 'openrouter', modelId: 'gpt-4o' });
    expect(profileOf(h, 's')).toMatchObject({ maxToolPresentation: 'full', doomLoopThreshold: 3 });
  });

  it.each([
    // [vision answer, provider, model, expected] — the lookup's answer wins; no answer leaves the old default.
    [true, 'openrouter', 'vision-model', true], [true, 'local', 'mystery-3b', true],
    [false, 'local', 'mystery-3b', false], [null, 'openrouter', 'unknown-model', false],
  ] as const)('picture support follows what the model catalog says (%s on %s)', async (answer, providerId, modelId, expected) => {
    const h = t.make({ context: async () => ({ contextLength: 8192, totalSlots: null }), providerType: typeOf, vision: async () => answer });
    await h.create({ sessionId: 'v', cwd: t.root, binding: { providerId, modelId } });
    expect(profileOf(h, 'v').supportsVision).toBe(expected);
  });

  it('the window shrinks to a local model\'s trained ceiling, but the same name on a cloud provider keeps its real window', async () => {
    const h = t.make({ context: async () => ({ contextLength: 1_000_000, totalSlots: null }), providerType: typeOf });
    await h.create({ sessionId: 'cloud', cwd: t.root, binding: { providerId: 'openrouter', modelId: 'qwen/qwen3.5-9b' } });
    await h.create({ sessionId: 'local', cwd: t.root, binding: { providerId: 'local', modelId: 'qwen/qwen3.5-9b' } });
    expect(sessionOf(h, 'cloud').opts.contextLength).toBe(1_000_000);
    expect(sessionOf(h, 'local').opts.contextLength).toBe(262144);
    // An unknown custom address guesses small when it is on this computer, large when it is far away.
    const ctx = async (b: any) => ({ contextLength: null, totalSlots: null, onThisComputer: b.modelId === 'here' });
    const custom = t.make({ context: ctx as any, providerType: async () => 'openai-compatible' });
    await custom.create({ sessionId: 'here', cwd: t.root, binding: { providerId: 'c1', modelId: 'here' } });
    await custom.create({ sessionId: 'away', cwd: t.root, binding: { providerId: 'c1', modelId: 'away' } });
    expect(sessionOf(custom, 'here').profileSnapshot.assumedContextWindow).toBe(32_768);
    expect(sessionOf(custom, 'away').profileSnapshot.assumedContextWindow).toBe(250_000);
  });

  it('helpers are rationed by the model: one for an unknown local model, as many as the engine has slots for a known one, hosted gets the standard cap', async () => {
    const slots: Record<string, number | null> = { 'mystery-3b': null, 'qwen3.6-35b-moe-q4': 2 };
    const context = async (b: any) => ({ contextLength: b.providerId === 'local' ? 8192 : 200_000, totalSlots: slots[b.modelId] ?? null });
    const h = t.make({ context, providerType: typeOf });
    const fill = (id: string) => { let n = 0; while (h.reserveSpecialist(id, { writer: false }).ok) n++; return n; };
    await h.create({ sessionId: 'unknown', cwd: t.root, binding: { providerId: 'local', modelId: 'mystery-3b' } });
    await h.create({ sessionId: 'known', cwd: t.root, binding: { providerId: 'local', modelId: 'qwen3.6-35b-moe-q4' } });
    await h.create({ sessionId: 'cloud', cwd: t.root, binding: { providerId: 'openrouter', modelId: 'gpt-4o' } });
    expect([fill('unknown'), fill('known'), fill('cloud')]).toEqual([1, 2, HOSTED_MAX_CONCURRENT_SPECIALISTS]);
    expect(h.reserveSpecialist('unknown', { writer: false })).toEqual({ ok: false, reason: 'at-capacity', max: 1 });
  });

  it('a local model whose slots were unknown at open is re-read once after its first turn, lifting the cap and correcting the window', async () => {
    let reads = 0;
    const late = async (b: any) => {
      const first = reads++ === 0;
      return b.providerId === 'local' ? { contextLength: first ? 32_768 : 8192, totalSlots: first ? null : 4 } : { contextLength: 200_000, totalSlots: null };
    };
    const h = t.make({ context: late, providerType: typeOf });
    await h.create({ sessionId: 'late', cwd: t.root, binding: { providerId: 'local', modelId: 'qwen3.6-35b-moe-q4' } });
    expect(h.reserveSpecialist('late', { writer: false }).ok).toBe(true);
    expect(h.reserveSpecialist('late', { writer: false })).toMatchObject({ ok: false, max: 1 });
    expect(sessionOf(h, 'late').contextWindowTokens).toBe(32_768);
    await talk(h, 'late', 'hi');
    expect(reads).toBe(2);
    expect(sessionOf(h, 'late').contextWindowTokens).toBe(8192);
    for (let i = 0; i < 3; i++) expect(h.reserveSpecialist('late', { writer: false }).ok).toBe(true);
    expect(h.reserveSpecialist('late', { writer: false })).toMatchObject({ ok: false, max: 4 });
    await talk(h, 'late', 'again');
    expect(reads).toBe(2);   // only ever once

    // A hosted chat never re-reads.
    let hostedReads = 0;
    const hosted = t.make({ context: async () => { hostedReads++; return { contextLength: 200_000, totalSlots: null }; }, providerType: typeOf });
    await hosted.create({ sessionId: 'h', cwd: t.root, binding: { providerId: 'openrouter', modelId: 'gpt-4o' } });
    await talk(hosted, 'h', 'hi');
    expect(hostedReads).toBe(1);
  });

  it('a model swap landing during the post-turn re-read is not undone by it, and overlapping starts keep their own slot counts', async () => {
    let releaseRead = () => {}; let reads = 0;
    const slow = async (b: any) => {
      reads++;
      if (b.modelId === 'qwen3.6-35b-moe-q4' && reads === 2) await new Promise<void>((r) => { releaseRead = r; });
      return { contextLength: 8192, totalSlots: b.providerId === 'local' ? (reads === 1 ? null : 2) : null };
    };
    const h = t.make({ context: slow as any, providerType: typeOf });
    await h.create({ sessionId: 'race', cwd: t.root, binding: { providerId: 'local', modelId: 'qwen3.6-35b-moe-q4' } });
    h.send('race', 'hi');
    await vi.waitFor(() => expect(reads).toBe(2));
    await h.setBinding('race', { providerId: 'openrouter', modelId: 'gpt-4o' });
    releaseRead();
    await entryOf(h, 'race').running; await h.drain('race');
    expect(sessionOf(h, 'race').binding).toEqual({ providerId: 'openrouter', modelId: 'gpt-4o' });
    expect(sessionOf(h, 'race').profileSnapshot.maxConcurrentSpecialists).toBe(HOSTED_MAX_CONCURRENT_SPECIALISTS);

    let releaseA = () => {}; const stallA = new Promise<void>((r) => { releaseA = r; });
    const two = t.make({
      providerType: typeOf,
      context: (async (b: any) => { if (b.modelId === 'model-a-qwen3.6-35b-moe') { await stallA; return { contextLength: 8192, totalSlots: 2 }; } return { contextLength: 8192, totalSlots: 4 }; }) as any,
    });
    const a = two.create({ sessionId: 'a', cwd: t.root, binding: { providerId: 'local', modelId: 'model-a-qwen3.6-35b-moe' } });
    await two.create({ sessionId: 'b', cwd: t.root, binding: { providerId: 'local', modelId: 'model-b-qwen3.5-9b' } });
    releaseA(); await a;
    expect(sessionOf(two, 'a').profileSnapshot.maxConcurrentSpecialists).toBe(2);
    expect(sessionOf(two, 'b').profileSnapshot.maxConcurrentSpecialists).toBe(4);
  });
});

describe('what a turn costs', () => {
  const t = withRig();
  const usageOf = async (providerType: string | null, pricing: any) => {
    const h = t.make({ providerType: async () => providerType as any, pricing: async () => pricing });
    const seen = record(h, 'turn-complete');
    await open(h, t.root); await talk(h, 's-1', 'hello');
    return (seen[0] as any).data.usage;
  };

  it.each([
    // [provider type, published rates, dollars (null = unknown/none), free]
    ['openrouter', { in: 1_000_000, out: 2_000_000 }, 7, false],
    ['openai-compatible', null, null, false],        // metered but unpriced is NOT free, and never $0
    ['local-engine', null, null, true],              // runs on this computer
    ['openrouter', { in: 0, out: 0 }, null, true],   // a free model
    ['local-engine', { in: 1_000_000, out: 2_000_000 }, null, true],   // never both a bill and "free"
  ] as const)('%s with rates %j shows cost %s, free=%s', async (type, pricing, cost, free) => {
    const usage = await usageOf(type, pricing);
    if (cost === null) expect(usage.costUsd).toBeNull(); else expect(usage.costUsd).toBeCloseTo(cost, 10);
    expect(usage.free).toBe(free);
  });

  it('prices each turn at the model that ran it across a mid-chat swap', async () => {
    const rates: Record<string, any> = { 'm-cheap': { in: 1_000_000, out: 2_000_000 }, 'm-dear': { in: 10_000_000, out: 20_000_000 } };
    const h = t.make({ providerType: async () => 'openrouter' as any, pricing: async (b: any) => rates[b.modelId] ?? null });
    const turns = record(h, 'turn-complete');
    await h.create({ sessionId: 's', cwd: t.root, binding: { providerId: 'p', modelId: 'm-cheap' } });
    await talk(h, 's', 'hello');
    await h.setBinding('s', { providerId: 'p', modelId: 'm-dear' });
    await talk(h, 's', 'again');
    expect(turns.map((e: any) => Math.round(e.data.usage.costUsd))).toEqual([7, 70]);
  });
});

describe('the memory-window size of a cloud chat', () => {
  const t = withRig();
  const binding = { providerId: 'chatgpt', modelId: 'plan-model' };
  const provider = { id: 'chatgpt', type: 'chatgpt', label: 'Plan', enabled: true, builtIn: true, hasKey: false, ready: true } as any;
  /** A host whose size lookup mirrors the real one: the chat's own size when it has one, else the default for new chats,
   *  reported back so the host saves it. `prefs` is the default and can be changed mid-test. */
  function cloudHost(providerType = 'chatgpt') {
    const state = { prefs: { openrouter: 'standard', chatgpt: 'standard' } as any };
    const catalog = new ModelCatalog(t.root, vi.fn(), {
      contextPreferences: () => state.prefs,
      chatgptModels: async () => [{ ...binding, id: binding.modelId, label: 'Plan', contextLength: 272000, maxContextLength: 872000 }],
    } as any);
    const h = t.make({
      home: true, providerType: async () => providerType as any,
      context: async (b, mode?: ContextMode) => {
        const contextMode = mode ?? state.prefs.chatgpt;
        return { contextLength: await catalog.contextLengthFor(b, [provider], { mode: contextMode }), totalSlots: null, contextMode };
      },
    });
    const turns = record(h, 'turn-complete');
    const windowAfterTurn = async (id: string) => { await talk(h, id, 'hello'); return (turns.at(-1) as any).data.usage.contextLength; };
    const sizeOf = (id: string) => new ContextSizeStore(new NativeHome(t.root)).get(id);
    return { h, state, windowAfterTurn, sizeOf };
  }

  it('a chat keeps its own size: changing the default moves new chats only, never an open, reopened or model-switched one', async () => {
    const { h, state, windowAfterTurn } = cloudHost();
    await h.create({ sessionId: 'original', cwd: t.root, binding });
    expect(await windowAfterTurn('original')).toBe(272000);
    state.prefs = { ...state.prefs, chatgpt: 'long' };
    expect(await windowAfterTurn('original')).toBe(272000);
    await h.create({ sessionId: 'new', cwd: t.root, binding });
    expect(await windowAfterTurn('new')).toBe(872000);
    await h.destroy('original'); await h.resume('original', t.root);
    expect(await windowAfterTurn('original')).toBe(272000);
    state.prefs = { ...state.prefs, chatgpt: 'medium' };
    expect(await h.setBinding('original', binding)).toBe(true);
    expect(await windowAfterTurn('original')).toBe(272000);
  });

  it('a chat closed while its size is still being saved reopens at its own size, not the default', async () => {
    // Slow only the size save, so the close always arrives first (seen by chance on CI, 2026-12-19).
    const { h, state, windowAfterTurn } = cloudHost();
    const mutate = NativeHome.prototype.mutateJson;
    const slow = vi.spyOn(NativeHome.prototype, 'mutateJson').mockImplementation(async function (this: NativeHome, ...args: any[]) {
      if (args[0] === 'context-sizes.json') await new Promise((resolve) => setTimeout(resolve, 200));
      return (mutate as any).apply(this, args);
    });
    try {
      await h.create({ sessionId: 'quick', cwd: t.root, binding });
      await h.destroy('quick');
      state.prefs = { ...state.prefs, chatgpt: 'long' };
      expect(await h.resume('quick', t.root)).toBe(true);
      expect(await windowAfterTurn('quick')).toBe(272000);
    } finally { slow.mockRestore(); }
  });

  it('a chat from before sizes were saved takes the default on its first reopen, then keeps it', async () => {
    const { h, state, windowAfterTurn, sizeOf } = cloudHost();
    await h.create({ sessionId: 'old', cwd: t.root, binding });
    // The save is fire-and-forget: wait for it to land before removing the file.
    await vi.waitFor(() => expect(sizeOf('old')).toBe('standard'));
    await h.destroy('old');
    // As if the chat predated the size file: nothing saved for it.
    fs.rmSync(path.join(t.root, '.youcoded', 'context-sizes.json'), { force: true });
    state.prefs = { ...state.prefs, chatgpt: 'medium' };
    expect(await h.resume('old', t.root)).toBe(true);
    expect(await windowAfterTurn('old')).toBe(500000);
    // WHY: the first reopen also saves its size fire-and-forget. Without waiting, a slow disk
    // lets the second reopen read "nothing saved" and take the new default (872000, flaky on CI).
    await vi.waitFor(() => expect(sizeOf('old')).toBe('medium'));
    await h.destroy('old');
    state.prefs = { ...state.prefs, chatgpt: 'long' };
    expect(await h.resume('old', t.root)).toBe(true);
    expect(await windowAfterTurn('old')).toBe(500000);
  });

  it('picking a size changes an open chat at once, tells every screen, survives a reopen, and says when the model holds less', async () => {
    const { h, windowAfterTurn, sizeOf } = cloudHost();
    const records: any[] = [];
    h.on('session-context', (e: any) => records.push(e.context));
    await h.create({ sessionId: 'live', cwd: t.root, binding });
    expect(await windowAfterTurn('live')).toBe(272000);
    expect(await h.setContextSize('live', 'medium')).toEqual({ status: 'changed' });
    expect(await windowAfterTurn('live')).toBe(500000);
    expect(records.at(-1)).toMatchObject({ contextWindowTokens: 500000, contextSize: { kind: 'chosen', mode: 'medium', capped: false } });
    await vi.waitFor(() => expect(sizeOf('live')).toBe('medium'));
    await h.destroy('live');
    expect(await h.resume('live', t.root)).toBe(true);
    expect(await windowAfterTurn('live')).toBe(500000);
    // A model that holds less than the size picked is reported as capped.
    expect(await h.setContextSize('live', 'long')).toEqual({ status: 'changed' });
    expect(records.at(-1)).toMatchObject({ contextWindowTokens: 872000, contextSize: { kind: 'chosen', mode: 'long', capped: true } });
    // Not open, or not a provider whose size can be picked: refused, nothing changed.
    expect(await h.setContextSize('nobody', 'medium')).toEqual({ status: 'failed', reason: 'not-live' });
    const local = cloudHost('local-engine');
    await local.h.create({ sessionId: 'l', cwd: t.root, binding });
    expect(await local.h.setContextSize('l', 'medium')).toEqual({ status: 'failed', reason: 'not-adjustable' });
  });

  it('a chat that holds more than the new size asks first, changes nothing, and only a summary lets it shrink', async () => {
    // WHY real turns: the summary commit is checked against what was actually saved, so a chat that exists only in memory can never be summarised.
    const sizes: Record<string, number> = { long: 200_000, standard: 32_768 };
    const h = t.make({
      home: true, model: async () => summaryModel(), providerType: async () => 'chatgpt' as any,
      context: async (_b, mode?: ContextMode) => { const contextMode = mode ?? 'long'; return { contextLength: sizes[contextMode], totalSlots: null, contextMode }; },
    });
    await h.create({ sessionId: 's', cwd: t.root, binding });
    for (let i = 0; i < 10; i++) await talk(h, 's', `question ${i} ${'x'.repeat(16_000)}`);
    const before = JSON.stringify(sessionOf(h, 's').history);
    const compact = vi.spyOn(h, 'compact');
    expect(await h.setContextSize('s', 'standard')).toEqual({ status: 'needs-summary' });
    expect(compact).not.toHaveBeenCalled();
    expect(JSON.stringify(sessionOf(h, 's').history)).toBe(before);
    // A reply still running refuses the summary and keeps the old size.
    entryOf(h, 's').inFlight = true;
    expect(await h.setContextSize('s', 'standard', true)).toEqual({ status: 'failed', reason: 'turn-in-flight' });
    entryOf(h, 's').inFlight = false;
    expect(await h.setContextSize('s', 'standard', true)).toEqual({ status: 'changed', summarized: true });
    expect(sessionOf(h, 's').fitForWindow(32_768)).toBe('fits');
    // The size it already has is not re-applied.
    compact.mockClear();
    expect(await h.setContextSize('s', 'standard', true)).toEqual({ status: 'changed' });
    expect(compact).not.toHaveBeenCalled();
  });
});

describe('switching an open chat to a smaller model', () => {
  const t = withRig();
  const SMALL = { providerId: 'openrouter', modelId: 'small' };
  const sizes: Record<string, number | null> = { big: 200_000, small: 32_768, tiny: 64, unknown: null };
  // WHY real turns, not seeded history: the host's summary commit is checked against what was actually saved to disk,
  // so a chat that only exists in memory can never be summarised.
  const summarising = async () => summaryModel();
  const fatten = async (h: any, turns = 10) => { for (let i = 0; i < turns; i++) await talk(h, 's', `question ${i} ${'x'.repeat(16_000)}`); };
  const rig = async (model: any = summarising) => {
    const h = t.make({ model, context: async (b) => ({ contextLength: sizes[b.modelId] ?? 200_000, totalSlots: null }) });
    await h.create({ sessionId: 's', cwd: t.root, binding: { providerId: 'openrouter', modelId: 'big' } });
    await fatten(h);
    return h;
  };

  it('a chat that no longer fits asks first and changes nothing; "summarize and switch" shrinks it on the old model, announces it, and forgets loaded skills', async () => {
    const h = await rig();
    const before = JSON.stringify(sessionOf(h, 's').history);
    const pushes: any[] = []; h.on('compaction', (e) => pushes.push(e));
    expect(await h.switchModel('s', SMALL)).toEqual({ status: 'needs-summary' });
    expect(h.getBinding('s')).toMatchObject({ modelId: 'big' });
    expect(JSON.stringify(sessionOf(h, 's').history)).toBe(before);
    sessionOf(h, 's').servedSkills.add('some:skill');

    expect(await h.switchModel('s', SMALL, true)).toEqual({ status: 'switched', summarized: true });
    expect(h.getBinding('s')).toMatchObject({ modelId: 'small' });
    expect(pushes[0]).toMatchObject({ sessionId: 's', phase: 'start' });   // every screen draws the spinner from this push
    expect(sessionOf(h, 's').fitForWindow(32_768)).toBe('fits');
    expect(sessionOf(h, 's').servedSkills.size).toBe(0);   // a summary retires the skill bodies, so "already loaded" would lie
  });

  it('a chat that closes while the new model\'s window is being checked is reported, not switched or offered a summary', async () => {
    // WHY a chat too big for the new model: a stale "needs a summary" answer would otherwise look like a live chat
    let h: any; let closeDuringCheck = false;
    h = t.make({ model: summarising, context: async (b) => { if (closeDuringCheck) await h.destroy('s'); return { contextLength: sizes[b.modelId] ?? 200_000, totalSlots: null }; } });
    await h.create({ sessionId: 's', cwd: t.root, binding: { providerId: 'openrouter', modelId: 'big' } });
    await fatten(h);
    closeDuringCheck = true;
    expect(await h.switchModel('s', SMALL)).toEqual({ status: 'failed', reason: 'not-live' });
  });

  it('a chat that fits switches at once; an unknown window never blocks; too small for even the fixed prompt fails without a summary', async () => {
    const h = await rig();
    // (the chat is already large: a model with an unknown window still never blocks)
    expect(await h.switchModel('s', { providerId: 'openrouter', modelId: 'unknown' })).toEqual({ status: 'switched' });
    expect(await h.switchModel('s', { providerId: 'openrouter', modelId: 'big' })).toEqual({ status: 'switched' });
    await h.setBinding('s', { providerId: 'openrouter', modelId: 'big' });
    const compact = vi.spyOn(h, 'compact');
    expect(await h.switchModel('s', { providerId: 'openrouter', modelId: 'tiny' }, true)).toEqual({ status: 'failed', reason: 'too-small' });
    expect(compact).not.toHaveBeenCalled();
    expect(h.getBinding('s')).toMatchObject({ modelId: 'big' });
    expect(await h.switchModel('gone', SMALL)).toEqual({ status: 'failed', reason: 'not-live' });
  });

  it('Stop during the summary, or a summary that fails, leaves the chat on its current model with its history intact', async () => {
    const stalled = new ReadableStream({ start(c) {
      c.enqueue({ type: 'stream-start', warnings: [] }); c.enqueue({ type: 'text-start', id: 'p' });
      c.enqueue({ type: 'text-delta', id: 'p', delta: 'partial handoff' });
    } });
    let stall = false;
    const h = await rig(async () => (stall ? new MockLanguageModelV4({ doStream: async () => ({ stream: stalled as any }) }) : summaryModel()) as any);
    stall = true;
    const before = JSON.stringify(sessionOf(h, 's').history);
    const events = record(h, 'compact-summary');
    const switching = h.switchModel('s', SMALL, true);
    await vi.waitFor(() => expect(entryOf(h, 's').compacting).toBeTruthy());
    await h.interrupt('s');
    expect(await switching).toEqual({ status: 'failed', reason: 'interrupted' });
    expect(events).toEqual([]);
    expect(JSON.stringify(sessionOf(h, 's').history)).toBe(before);
    expect(h.getBinding('s')).toMatchObject({ modelId: 'big' });

    // A reply still running refuses the summary.
    const busy = await rig();
    entryOf(busy, 's').inFlight = true;
    expect(await busy.switchModel('s', SMALL, true)).toEqual({ status: 'failed', reason: 'turn-in-flight' });
    entryOf(busy, 's').inFlight = false;
  });
});

describe('"what the assistant was given" for a chat', () => {
  const t = withRig();
  // WHY the .git marker: it stops the instruction-file walk escaping into whatever CLAUDE.md sits above /tmp.
  const withGit = () => fs.mkdirSync(path.join(t.root, '.git'));
  const contextFor = (h: any, sessionId: string, cwd: string) => new Promise<any>((resolve) => {
    h.on('session-context', (e: any) => { if (e.sessionId === sessionId) resolve(e.context); });
    void h.create({ sessionId, cwd, binding: BINDING });
  });

  it('every chat gets a record, naming the project file and carrying no file bodies, and the panel reads exactly what the model got', async () => {
    withGit();
    const h = t.make();
    const plain = await contextFor(h, 'plain', t.root);
    expect(plain.projectInstructions).toBeNull();
    expect(plain.droppedMcpServers).toEqual([]);
    expect(plain.tools.length).toBeGreaterThan(0);
    expect(plain.modelLabel).toBe('m');
    expect(h.sessionContextText('plain', 'project')).toEqual({ error: 'not-found' });
    expect(h.sessionContextText('plain', 'skill', 'no-such-skill')).toEqual({ error: 'unreadable' });
    expect(h.sessionContextText('never-opened', 'project')).toEqual({ error: 'not-live' });

    const body = ['# Rules', '', '## One', 'first', '', 'PROJECT_MARKER', ...Array(500).fill('detail')].join('\n');
    fs.writeFileSync(path.join(t.root, 'CLAUDE.md'), body);
    const ctx = await contextFor(h, 'with-file', t.root);
    expect(ctx.projectInstructions.path).toBe(path.join(t.root, 'CLAUDE.md'));
    // WHY the key lists: a body creeping into every chat's state (47 skills are 619 KB) is invisible in review and expensive forever.
    expect(Object.keys(ctx.projectInstructions).sort()).toEqual(['note', 'path', 'truncated']);
    for (const skill of ctx.skills) expect(Object.keys(skill).sort()).toEqual(['description', 'id', 'label']);
    const ids = ctx.systemPromptSections.map((s: any) => s.id);
    expect(ids).toEqual(expect.arrayContaining(['identity', 'preset']));
    expect(ids).not.toContain('project');   // it has its own tab; showing it twice says the same thing twice
    expect(ctx.systemPrompt).toContain('PROJECT_MARKER');
    const res: any = h.sessionContextText('with-file', 'project');
    expect(res.full).toBe(body);
    expect(res.text.length).toBeGreaterThan(0);
  });

  it('serves the captured copy of each ancestor instruction file even after the disk changes', async () => {
    withGit();
    const child = path.join(t.root, 'child'); fs.mkdirSync(child);
    fs.writeFileSync(path.join(t.root, 'AGENTS.md'), 'PARENT_SNAPSHOT');
    fs.writeFileSync(path.join(child, 'CLAUDE.md'), 'CHILD_SNAPSHOT');
    const h = t.make();
    const ctx = await contextFor(h, 'chain', child);
    const files = ctx.projectInstructionFiles.filter((f: any) => f.path.startsWith(t.root));
    expect(files.map((f: any) => f.path)).toEqual([path.join(t.root, 'AGENTS.md'), path.join(child, 'CLAUDE.md')]);
    fs.writeFileSync(path.join(t.root, 'AGENTS.md'), 'CHANGED');
    expect((h.sessionContextText('chain', 'project', files[0].path) as any).full).toBe('PARENT_SNAPSHOT');
    expect(h.sessionContextText('chain', 'project', path.join(t.root, 'other.md'))).toEqual({ error: 'not-found' });
  });

  it('a swap or a late window reading re-pushes the record with only the model and window changed, and a chat still opens when the file cannot be read', async () => {
    withGit();
    let window = 4096;
    const windows: Record<string, number> = { big: 1_000_000, small: 8192 };
    const h = t.make({ context: async (b: any) => ({ contextLength: windows[b.modelId] ?? window, totalSlots: null }) });
    const pushed: any[] = []; h.on('session-context', (e: any) => pushed.push(e.context));
    await h.create({ sessionId: 's', cwd: t.root, binding: { providerId: 'openrouter', modelId: 'big' } });
    expect(pushed[0].contextWindowTokens).toBe(1_000_000);
    await h.setBinding('s', { providerId: 'openrouter', modelId: 'small' });
    expect(pushed[1]).toEqual({ ...pushed[0], modelLabel: 'small', contextWindowTokens: 8192 });
    await h.setBinding('s', { providerId: 'openrouter', modelId: 'small' });
    expect(pushed).toHaveLength(2);   // same model again: nothing to say

    await h.create({ sessionId: 'slots', cwd: t.root, binding: { providerId: 'openrouter', modelId: 'local' } });
    const first = pushed.length;
    window = 32768;   // the engine's real reading once a turn loaded the model
    await (h as any).refreshLocalSlots('slots', entryOf(h, 'slots'));
    expect(pushed).toHaveLength(first + 1);
    expect(pushed.at(-1).contextWindowTokens).toBe(32768);

    // A DIRECTORY named CLAUDE.md exists but cannot be read; the chat must still open.
    const dir = path.join(t.root, 'unreadable');
    fs.mkdirSync(path.join(dir, 'CLAUDE.md'), { recursive: true }); fs.mkdirSync(path.join(dir, '.git'));
    await h.create({ sessionId: 'broken', cwd: dir, binding: BINDING });
    expect((await h.getHistoryAsync('broken'))).not.toBeNull();
  });
});

describe('the working style a chat opens in', () => {
  const t = withRig();
  it('the chosen style sets the first permission mode, beats only by the person\'s own change, and survives a restart', async () => {
    const store = new SessionStore(new NativeHome(t.root));
    const h = t.make({ store, home: true });
    const pushed: any[] = []; h.on('permission-mode', (e) => pushed.push(e));
    await h.create({ sessionId: 'a', cwd: t.root, binding: BINDING, presetId: 'coder' });
    await h.create({ sessionId: 'b', cwd: t.root, binding: BINDING });
    expect(store.readHeader('a', t.root)?.harnessId).toBe('coder');
    expect(h.getPermissionMode('a')).toBe('auto-edit');
    expect(store.readHeader('b', t.root)?.harnessId).toBe('assistant');
    expect(h.getPermissionMode('b')).toBe('ask');
    expect(pushed).toEqual([{ sessionId: 'a', mode: 'auto-edit' }, { sessionId: 'b', mode: 'ask' }]);
    h.setPermissionMode('a', 'ask');
    expect(pushed.at(-1)).toEqual({ sessionId: 'a', mode: 'ask' });
    await h.destroy('a'); await h.resume('a', t.root);     // same app run: in memory
    expect(h.getPermissionMode('a')).toBe('ask');
    const saved = new PermissionModeStore(new NativeHome(t.root));
    await vi.waitFor(() => expect(saved.get('a')).toBe('ask'));
    await h.create({ sessionId: 'unsaved', cwd: t.root, binding: BINDING, presetId: 'coder' });
    await h.destroyAll();

    const restarted = t.make({ home: true });
    await restarted.resume('a', t.root); await restarted.resume('unsaved', t.root);
    expect(restarted.getPermissionMode('a')).toBe('ask');             // the person's choice, not the style default
    expect(restarted.getPermissionMode('unsaved')).toBe('auto-edit'); // nothing saved: style default

    // Rapid changes keep the latest, whichever save finishes last.
    let current: 'ask' | 'full-auto' = 'full-auto';
    const first = saved.set('rapid', () => current);
    current = 'ask';
    await Promise.all([first, saved.set('rapid', () => current)]);
    expect(saved.get('rapid')).toBe('ask');
  });

  it('an older chat saved under the retired "chat" style opens as an assistant without rewriting its file', async () => {
    const store = new SessionStore(new NativeHome(t.root));
    await store.create({ v: 1, sessionId: 'legacy', harnessId: 'chat', binding: BINDING, cwd: t.root, createdAt: Date.now() });
    const h = t.make();
    expect(await h.resume('legacy', t.root)).toBe(true);
    expect(h.getHarnessId('legacy')).toBe('assistant');
    expect(store.readHeader('legacy', t.root)?.harnessId).toBe('chat');
  });
});

describe('money, tools, saving and cut-off replies', () => {
  const t = withRig();

  it('a chat reads the spending pause live, so a change reaches chats already open', async () => {
    let amount: number | null = null;
    const h = new NativeSessionHost(
      new SessionStore(new NativeHome(t.root)), factory, (async () => ({ contextLength: null, totalSlots: null })) as any,
      async () => null, async () => null, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      new SpecialistCatalog({ claudeUserDir: null }), undefined, undefined, undefined, () => amount,
    );
    t.hosts.push(h);
    await open(h, t.root, 'money');
    const { spendPause } = sessionOf(h, 'money').opts;
    expect(spendPause()).toBeNull();
    amount = 2;
    expect(spendPause()).toBe(2);
  });

  it('a catalog that says no tools gives a chat-only profile and marks the session record', async () => {
    const h = t.make({ support: async (b) => (b.modelId === 'chat-only' ? { tools: false } : null) });
    const contexts: any[] = []; h.on('session-context', (e: any) => contexts.push(e.context));
    await h.create({ sessionId: 'nt', cwd: t.root, binding: { providerId: 'openrouter', modelId: 'chat-only' } });
    expect(sessionOf(h, 'nt').profileSnapshot.supportsTools).toBe(false);
    expect(contexts.at(-1).noTools).toBe(true);
    expect(contexts.at(-1).tools).toEqual([]);
    await h.setBinding('nt', { providerId: 'openrouter', modelId: 'gpt-4o' });
    expect(contexts.at(-1).noTools).toBeUndefined();
  });

  it('switching between a model on this computer and one elsewhere adds and removes the notification instruction', async () => {
    const h = t.make({ providerType: async (b) => (b.providerId === 'local' ? 'local-engine' : 'openrouter') });
    const pushed: any[] = []; h.on('session-context', (e: any) => pushed.push(e.context));
    await h.create({ sessionId: 's-notify', cwd: t.root, binding: { providerId: 'openrouter', modelId: 'away' } });
    const sent = () => sessionOf(h, 's-notify').contextInventory().systemPrompt as string;
    const atStart = sent();
    expect(atStart).toContain(NOTIFY_INSTRUCTION);
    await h.setBinding('s-notify', { providerId: 'local', modelId: 'here' });
    expect(sent()).not.toContain('NotifyUser');
    expect(JSON.stringify(pushed.at(-1).systemPromptSections)).not.toContain('NotifyUser');
    await h.setBinding('s-notify', { providerId: 'openrouter', modelId: 'away' });
    expect(sent()).toBe(atStart);
    await h.create({ sessionId: 's-notify-2', cwd: t.root, binding: { providerId: 'local', modelId: 'here' } });
    const local = sessionOf(h, 's-notify-2');
    expect(local.contextInventory().systemPrompt).not.toContain('NotifyUser');
    await h.setBinding('s-notify-2', { providerId: 'openrouter', modelId: 'away' });
    expect(local.contextInventory().systemPrompt).toContain(NOTIFY_INSTRUCTION);
  });

  it('a chat that cannot be written to disk says so once, with the system words', async () => {
    const store = new SessionStore(new NativeHome(t.root));
    store.retryDelaysMs = [];
    const h = t.make({ store });
    const contexts: any[] = []; h.on('session-context', (e: any) => contexts.push(e.context));
    await open(h, t.root, 'full');
    (store as any).home.appendSessionLine = async () => { throw new Error('ENOSPC: no space left on device'); };
    await h.send('full', 'hello');
    await vi.waitFor(() => expect(contexts.at(-1).notSaved).toBe('ENOSPC: no space left on device'));
    await h.send('full', 'again');
    expect(contexts.filter((c) => c.notSaved)).toHaveLength(1);
  });

  it('a reply cut off by quitting is saved as ended when reopened, once; a finished one is left alone', async () => {
    const store = new SessionStore(new NativeHome(t.root));
    const endings = () => store.readEvents('cut', t.root).filter((e) => e.type === 'session-error');
    let hang = true;
    const model = async () => new MockLanguageModelV4({
      doStream: async () => (hang
        ? { stream: new ReadableStream<any>({ start() { /* never answers */ } }) }
        : { stream: simulateReadableStream({ chunks: stream(...textChunks('t', 'done'), finishChunk('stop')) }) }),
    });
    const make = () => t.make({ store, model });
    const first = make();
    await open(first, t.root, 'cut');
    first.send('cut', 'hello');
    await vi.waitFor(() => expect(store.readEvents('cut', t.root).some((e) => e.type === 'user-message')).toBe(true));
    await first.destroyAll();
    expect(endings()).toHaveLength(0);
    hang = false;
    const second = make();
    expect(await second.resume('cut', t.root)).toBe(true);
    expect(endings()).toMatchObject([{ data: { errorCode: 'cut-off', errorKind: 'temporary' } }]);
    await second.destroyAll();
    const third = make();
    await third.resume('cut', t.root);
    expect(endings()).toHaveLength(1);
    third.send('cut', 'again');
    await vi.waitFor(() => expect(store.readEvents('cut', t.root).some((e) => e.type === 'turn-complete')).toBe(true));
    await third.destroyAll();
    const fourth = make();
    await fourth.resume('cut', t.root);
    expect(endings()).toHaveLength(1);
  });
});
