import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { NativeHome } from '../src/main/native-home';
import { SessionStore } from '../src/main/harness/session-store';
import { NativeSessionHost } from '../src/main/harness/native-session-host';
import { ChatModelSettings } from '../src/main/harness/chat-model-settings';
import { ModelCatalog } from '../src/main/providers/model-catalog';
import type { ContextMode, ContextPreferences } from '../src/shared/context-preferences';
import { ContextSizeStore } from '../src/main/harness/context-size-store';
import type { ProviderStatus } from '../src/shared/provider-types';
import type { TranscriptEvent } from '../src/shared/types';

const binding = { providerId: 'chatgpt', modelId: 'plan-model' };
const provider: ProviderStatus = { id: 'chatgpt', type: 'chatgpt', label: 'Plan', enabled: true, builtIn: true, hasKey: false, ready: true };
const modelFactory = async () => new MockLanguageModelV4({ doStream: async () => ({ stream: simulateReadableStream({ chunks: [
  { type: 'stream-start', warnings: [] },
  { type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'Hello' }, { type: 'text-end', id: 't' },
  { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 2, text: 2, reasoning: 0 } } },
] }) }) });

describe('saved cloud budgets in native session lifecycle', () => {
  let root: string;
  let host: NativeSessionHost;
  let preferences: ContextPreferences;
  let turns: TranscriptEvent[];
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-cloud-context-'));
    preferences = { openrouter: 'standard', chatgpt: 'standard' };
    const catalog = new ModelCatalog(root, vi.fn(), {
      contextPreferences: () => preferences,
      chatgptModels: async () => [{ ...binding, id: binding.modelId, label: 'Plan model', contextLength: 272000, maxContextLength: 872000 }],
    });
    // Mirrors create-runtime's lookup: the chat's own size when it has one, else the
    // default for new chats, reported back so the host saves it.
    host = new NativeSessionHost(new SessionStore(new NativeHome(root)), modelFactory,
      async (b, mode?: ContextMode) => {
        const contextMode = mode ?? preferences.chatgpt;
        return { contextLength: await catalog.contextLengthFor(b, [provider], { mode: contextMode }), totalSlots: null, contextMode };
      },
      async () => 'chatgpt', async () => null,
      undefined, undefined, undefined, undefined, undefined, undefined, new NativeHome(root));
    turns = [];
    host.on('transcript-event', (event: TranscriptEvent) => { if (event.type === 'turn-complete') turns.push(event); });
  });
  afterEach(async () => {
    await host.destroyAll();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });

  async function windowAfterTurn(id: string): Promise<number | null> {
    const count = turns.length;
    expect(host.send(id, 'hello').status).toBe('sent');
    await vi.waitFor(() => expect(turns.length).toBe(count + 1));
    await host.drain(id);
    return (turns[count].data as { usage: { contextLength: number | null } }).usage.contextLength;
  }

  it('a chat keeps its own size: changing the default moves new chats only, never an open or reopened one', async () => {
    await host.create({ sessionId: 'original', cwd: root, binding });
    expect(await windowAfterTurn('original')).toBe(272000);
    preferences = { ...preferences, chatgpt: 'long' };
    expect(await windowAfterTurn('original')).toBe(272000);
    await host.create({ sessionId: 'new', cwd: root, binding });
    expect(await windowAfterTurn('new')).toBe(872000);
    await host.destroy('original');
    expect(await host.resume('original', root)).toBe(true);
    expect(await windowAfterTurn('original')).toBe(272000);
  });

  it('a chat from before sizes were saved takes the default on its first reopen, then keeps it', async () => {
    await host.create({ sessionId: 'old', cwd: root, binding });
    // The save is fire-and-forget: wait for it to land before removing the file.
    await vi.waitFor(() => expect(new ContextSizeStore(new NativeHome(root)).get('old')).toBe('standard'));
    await host.destroy('old');
    // As if the chat predated the size file: nothing saved for it.
    fs.rmSync(path.join(root, '.youcoded', 'context-sizes.json'), { force: true });
    preferences = { ...preferences, chatgpt: 'medium' };
    expect(await host.resume('old', root)).toBe(true);
    expect(await windowAfterTurn('old')).toBe(500000);
    await host.destroy('old');
    preferences = { ...preferences, chatgpt: 'long' };
    expect(await host.resume('old', root)).toBe(true);
    expect(await windowAfterTurn('old')).toBe(500000);
  });

  it('a chat closed while its size is still being saved reopens at its own size, not the default', async () => {
    // Slow only the size save, so the close always arrives first (seen by chance on CI, 2026-12-19).
    const mutate = NativeHome.prototype.mutateJson;
    const slow = vi.spyOn(NativeHome.prototype, 'mutateJson').mockImplementation(async function (this: NativeHome, ...args: any[]) {
      if (args[0] === 'context-sizes.json') await new Promise((resolve) => setTimeout(resolve, 200));
      return (mutate as any).apply(this, args);
    });
    try {
      await host.create({ sessionId: 'quick', cwd: root, binding });
      await host.destroy('quick');
      preferences = { ...preferences, chatgpt: 'long' };
      expect(await host.resume('quick', root)).toBe(true);
      expect(await windowAfterTurn('quick')).toBe(272000);
    } finally { slow.mockRestore(); }
  });

  it('switching model keeps the chat\'s size, whatever the default is now', async () => {
    await host.create({ sessionId: 'switch', cwd: root, binding });
    expect(await windowAfterTurn('switch')).toBe(272000);
    preferences = { ...preferences, chatgpt: 'medium' };
    expect(await host.setBinding('switch', binding)).toBe(true);
    expect(await windowAfterTurn('switch')).toBe(272000);
  });

  it('setContextSize changes an open chat at once, tells every screen, and is kept across a reopen', async () => {
    const records: any[] = [];
    host.on('session-context', (e: any) => records.push(e.context));
    await host.create({ sessionId: 'live', cwd: root, binding });
    expect(await windowAfterTurn('live')).toBe(272000);
    expect(await host.setContextSize('live', 'medium')).toEqual({ status: 'changed' });
    expect(await windowAfterTurn('live')).toBe(500000);
    expect(records.at(-1)).toMatchObject({ contextWindowTokens: 500000, contextSize: { kind: 'chosen', mode: 'medium', capped: false } });
    await vi.waitFor(() => expect(new ContextSizeStore(new NativeHome(root)).get('live')).toBe('medium'));
    await host.destroy('live');
    expect(await host.resume('live', root)).toBe(true);
    expect(await windowAfterTurn('live')).toBe(500000);
  });

  it('a model that holds less than the size picked is reported as capped', async () => {
    const records: any[] = [];
    host.on('session-context', (e: any) => records.push(e.context));
    await host.create({ sessionId: 'big', cwd: root, binding });
    expect(await host.setContextSize('big', 'long')).toEqual({ status: 'changed' });
    expect(records.at(-1)).toMatchObject({ contextWindowTokens: 872000, contextSize: { kind: 'chosen', mode: 'long', capped: true } });
  });

  it('setContextSize refuses a chat that is not open', async () => {
    expect(await host.setContextSize('nobody', 'medium')).toEqual({ status: 'failed', reason: 'not-live' });
  });
});

function settingsAt(mode: 'long') {
  const settings = new ChatModelSettings(undefined, () => true, async () => null);
  settings.holdContextMode('s', mode);
  return settings;
}

/** A host with only the pieces setContextSize touches. */
function fakeSizeHost(fit: 'fits' | 'needs-summary' | 'too-small', compactResult: any = { ok: true }, providerType = 'chatgpt') {
  const entry = { session: { fitForWindow: vi.fn(() => fit), binding, profileSnapshot: { providerType } } };
  const host: any = {
    entryReady: (NativeSessionHost.prototype as any).entryReady,
    live: new Map([['s', entry]]),
    settings: settingsAt('long'),
    resolveContextAndProfile: vi.fn(async () => ({ contextLength: 272_000 })),
    compact: vi.fn(async () => compactResult),
    setBinding: vi.fn(async () => true),
  };
  const call = (summarize?: boolean) => NativeSessionHost.prototype.setContextSize.call(host, 's', 'standard', summarize);
  return { host, call };
}

describe('NativeSessionHost.setContextSize', () => {
  it('a chat that holds more than the new size asks first and changes nothing', async () => {
    const { host, call } = fakeSizeHost('needs-summary');
    expect(await call()).toEqual({ status: 'needs-summary' });
    expect(host.compact).not.toHaveBeenCalled();
    expect(host.setBinding).not.toHaveBeenCalled();
    expect(host.settings.contextMode('s')).toBe('long');
  });

  it('Summarize runs the summary sized for the new size, then changes it', async () => {
    const { host, call } = fakeSizeHost('needs-summary');
    expect(await call(true)).toEqual({ status: 'changed', summarized: true });
    expect(host.compact).toHaveBeenCalledWith('s', undefined, 272_000);
    expect(host.compact.mock.invocationCallOrder[0]).toBeLessThan(host.setBinding.mock.invocationCallOrder[0]);
    expect(host.settings.contextMode('s')).toBe('standard');
  });

  it.each(['turn-in-flight', 'interrupted', 'summary-failed'])('a %s summary keeps the old size', async (reason) => {
    const { host, call } = fakeSizeHost('needs-summary', { ok: false, reason });
    expect(await call(true)).toEqual({ status: 'failed', reason });
    expect(host.setBinding).not.toHaveBeenCalled();
    expect(host.settings.contextMode('s')).toBe('long');
  });

  it('the size the chat already has is not re-applied', async () => {
    const { host } = fakeSizeHost('fits');
    expect(await NativeSessionHost.prototype.setContextSize.call(host, 's', 'long')).toEqual({ status: 'changed' });
    expect(host.setBinding).not.toHaveBeenCalled();
  });

  it.each(['local-engine', 'anthropic', 'openai-compatible'])('a %s chat\'s size is not changed here', async (type) => {
    const { host, call } = fakeSizeHost('fits', undefined, type);
    expect(await call()).toEqual({ status: 'failed', reason: 'not-adjustable' });
    expect(host.setBinding).not.toHaveBeenCalled();
  });
});
