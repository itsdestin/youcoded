// A built-in chat's thinking level through the real host: saved per chat, shown on every screen via the
// session record, kept across a reopen, and the model's own facts decide what the picker offers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { NativeHome } from '../src/main/native-home';
import { SessionStore } from '../src/main/harness/session-store';
import { NativeSessionHost, EFFORT_FACTS_RETRY_MS } from '../src/main/harness/native-session-host';
import { EffortStore } from '../src/main/harness/reasoning/store';
import type { ReasoningFacts } from '../src/shared/reasoning-types';

const binding = { providerId: 'anthropic', modelId: 'claude-opus-4-8' };
const FACTS: ReasoningFacts = { levels: ['low', 'medium', 'high', 'xhigh', 'max'], canTurnOff: true, control: 'effort', defaultLevel: 'high' };

describe('per-chat thinking level', () => {
  let root: string;
  let host: NativeSessionHost;
  let sent: any[];
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-effort-life-'));
    sent = [];
    const factory = async () => new MockLanguageModelV4({ doStream: async (req: any) => {
      sent.push(req.providerOptions);
      return { stream: simulateReadableStream({ chunks: [
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'Hi' }, { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 3 }, outputTokens: { total: 2 } } },
      ] as any }) };
    } });
    host = new NativeSessionHost(new SessionStore(new NativeHome(root)), factory as any,
      async () => ({ contextLength: 200_000, totalSlots: null }), async () => 'anthropic', async () => null,
      undefined, undefined, undefined, undefined, undefined, undefined, new NativeHome(root),
      undefined, undefined, {}, async () => FACTS);
  });
  afterEach(async () => {
    await host.destroyAll();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });

  async function turn(id: string) {
    const done: any[] = [];
    const on = (e: any) => { if (e.type === 'turn-complete') done.push(e); };
    host.on('transcript-event', on);
    expect(host.send(id, 'hello').status).toBe('sent');
    await vi.waitFor(() => expect(done.length).toBe(1));
    await host.drain(id);
    host.off('transcript-event', on);
  }

  it('a new chat shows the model\'s default level as chosen and sends no level (the provider uses that default)', async () => {
    const records: any[] = [];
    host.on('session-context', (e: any) => records.push(e.context));
    await host.create({ sessionId: 'c1', cwd: root, binding });
    await vi.waitFor(() => expect(records.at(-1)?.effort).toEqual({ chosen: 'high', levels: FACTS.levels, canTurnOff: true }));
    await turn('c1');
    expect(sent[0].anthropic.effort).toBeUndefined();
    expect(sent[0].anthropic.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
  });

  // A level the service refused used to stay in the model menu, though it could never be sent (card #375).
  it('stops offering a level the service refused, in this chat and the next one on that model', async () => {
    let refuse = true;
    const refusing = async () => new MockLanguageModelV4({ doStream: async () => {
      if (refuse) {
        refuse = false;
        throw new Error("Invalid value for reasoning_effort: 'max'. Supported values are: 'low', 'medium' and 'high'.");
      }
      return { stream: simulateReadableStream({ chunks: [
        { type: 'stream-start', warnings: [] },
        { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 3 }, outputTokens: { total: 2 } } },
      ] as any }) };
    } });
    const h = new NativeSessionHost(new SessionStore(new NativeHome(root)), refusing as any,
      async () => ({ contextLength: 200_000, totalSlots: null }), async () => 'anthropic', async () => null,
      undefined, undefined, undefined, undefined, undefined, undefined, new NativeHome(root),
      undefined, undefined, {}, async () => FACTS);
    const records = new Map<string, any>();
    h.on('session-context', (e: any) => records.set(e.sessionId, e.context));
    await h.create({ sessionId: 'r1', cwd: root, binding });
    await h.setEffort('r1', 'max');
    h.send('r1', 'hello');
    await vi.waitFor(() => expect(records.get('r1')?.effort).toEqual({ chosen: 'high', levels: ['low', 'medium', 'high'], canTurnOff: true }));
    await h.drain('r1');
    await h.create({ sessionId: 'r2', cwd: root, binding });
    await vi.waitFor(() => expect(records.get('r2')?.effort?.levels).toEqual(['low', 'medium', 'high']));
    await h.destroyAll();
  });

  it('a choice applies to the very next step, reaches every screen, and survives a reopen', async () => {
    const records: any[] = [];
    host.on('session-context', (e: any) => records.push(e.context));
    await host.create({ sessionId: 'c2', cwd: root, binding });
    expect(await host.setEffort('c2', 'high')).toEqual({ status: 'changed' });
    expect(records.at(-1).effort).toMatchObject({ chosen: 'high' });
    await turn('c2');
    expect(sent.at(-1).anthropic.effort).toBe('high');
    await vi.waitFor(() => expect(new EffortStore(new NativeHome(root)).get('c2')).toBe('high'));
    await host.destroy('c2');
    expect(await host.resume('c2', root)).toBe(true);
    await turn('c2');
    expect(sent.at(-1).anthropic.effort).toBe('high');
  });

  it('a level picked just before closing is the level the reopened chat uses', async () => {
    await host.create({ sessionId: 'c3', cwd: root, binding });
    expect(await host.setEffort('c3', 'high')).toEqual({ status: 'changed' });
    // No wait for the save: the reopen itself must wait for it.
    await host.destroy('c3');
    expect(await host.resume('c3', root)).toBe(true);
    await turn('c3');
    expect(sent.at(-1).anthropic.effort).toBe('high');
  });

  it('the levels still appear when the model list was not ready at open', async () => {
    // The saved model list can still be loading when a chat opens; the row must not stay hidden.
    let ready = false;
    const late = new NativeSessionHost(new SessionStore(new NativeHome(root)), (async () => new MockLanguageModelV4({})) as any,
      async () => ({ contextLength: 200_000, totalSlots: null }), async () => 'anthropic', async () => null,
      undefined, undefined, undefined, undefined, undefined, undefined, new NativeHome(root),
      undefined, undefined, {}, async () => (ready ? FACTS : null));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const records: any[] = [];
      late.on('session-context', (e: any) => records.push(e.context));
      await late.create({ sessionId: 'c-late', cwd: root, binding });
      await vi.advanceTimersByTimeAsync(0);
      expect(records.at(-1)?.effort?.levels ?? []).toEqual([]);
      ready = true;
      await vi.advanceTimersByTimeAsync(EFFORT_FACTS_RETRY_MS[0]);
      expect(records.at(-1)?.effort).toMatchObject({ levels: FACTS.levels, canTurnOff: true });
    } finally {
      vi.useRealTimers();
      await late.destroyAll();
    }
  });

  it('refuses an unknown level and a chat that is not open', async () => {
    await host.create({ sessionId: 'c3', cwd: root, binding });
    expect(await host.setEffort('c3', 'extreme')).toMatchObject({ status: 'failed', reason: 'error' });
    expect(await host.setEffort('nobody', 'high')).toEqual({ status: 'failed', reason: 'not-live' });
    expect(new EffortStore(new NativeHome(root)).get('c3')).toBe('auto');
  });

  it('a saved level the model cannot take is shown as the level it is clamped to, never off', async () => {
    const records: any[] = [];
    host.on('session-context', (e: any) => records.push(e.context));
    await host.create({ sessionId: 'c4', cwd: root, binding });
    await host.setEffort('c4', 'max');
    expect(records.at(-1).effort.chosen).toBe('max');
    // moving to a model whose levels stop at high
    const small = { providerId: 'anthropic', modelId: 'claude-sonnet-4-6' };
    (host as any).settings.reasoningFacts.set(`${small.providerId}\u0000${small.modelId}`, { levels: ['low', 'medium', 'high'], canTurnOff: false, control: 'effort' });
    expect(await host.setBinding('c4', small)).toBe(true);
    expect(records.at(-1).effort).toEqual({ chosen: 'high', levels: ['low', 'medium', 'high'], canTurnOff: false });
  });
});
