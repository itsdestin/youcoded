// The native /compact transport: host access, focus propagation and the renderer's handling. The summarising itself
// (HarnessSession.compactNow) is exercised in harness-session-compaction.test.ts.
//
// The point of this path is that it REPLACES a silent no-op: before it existed,
// choosing /compact in a native session went to guardedPtySend, returned false,
// and vanished. So the load-bearing assertions here are as much about honest
// refusals as about the happy path.
import { getChatNotice, clearChatNotice } from '../src/renderer/state/chat-notice-store';
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { NativeHome } from '../src/main/native-home';
import { SessionStore } from '../src/main/harness/session-store';
import { compactionSourceDigest } from '../src/main/harness/compaction-record';
import { dispatchSlashCommand } from '../src/renderer/state/slash-command-dispatcher';
import { controlFailureWords } from '../src/renderer/utils/notice-words';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { retryControlFailure } from '../src/renderer/state/control-failure-retry';
import { runNativeSlashAction } from '../src/renderer/state/native-slash-actions';
import { NativeSessionHost } from '../src/main/harness/native-session-host';
import type { TranscriptEvent } from '../src/shared/types';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { SHORT_FAKE_SUMMARY } from './helpers/harness-fakes';
// WHY: these tests feed the mock model RAW provider stream parts on purpose, with
// deliberately minimal shapes (usage carries only `total`, finishReason may be
// partial). The strict LanguageModelV4StreamPart type demands every usage field,
// so the literal is cast once here rather than padding every fixture.
const asParts = (chunks: unknown[]): LanguageModelV4StreamPart[] => chunks as unknown as LanguageModelV4StreamPart[];

function textModel(text: string) {
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: asParts([
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 'p1' },
          { type: 'text-delta', id: 'p1', delta: text },
          { type: 'text-end', id: 'p1' },
          { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 5 }, outputTokens: { total: 3 } } },
        ]),
      }),
    }),
  });
}

// The /compact transport and host access fence belong with the user-initiated
// compaction behavior, not in a separate task-numbered test suite.
describe('native /compact focus propagation', () => {
  it('correlates the live successful summary without changing committed source references or digests', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-compact-op-'));
    const store = new SessionStore(new NativeHome(root));
    const host = new NativeSessionHost(store, async () => textModel(SHORT_FAKE_SUMMARY), async () => ({ contextLength: null, totalSlots: null }), async () => null, async () => null);
    try {
      await host.create({ sessionId: 's', cwd: root, binding: { providerId: 'openrouter', modelId: 'm' } });
      for (let i = 0; i < 3; i++) {
        expect(host.send('s', `question ${i} ${'x'.repeat(400)}`)).toMatchObject({ status: 'sent' });
        await vi.waitFor(() => expect(host.isIdle('s')).toBe(true));
      }
      const lives: any[] = [];
      const events: TranscriptEvent[] = [];
      host.on('compaction', e => lives.push(e));
      host.on('transcript-event', e => events.push(e));
      expect(await host.compact('s')).toEqual({ ok: true });
      const live = events.find(e => e.type === 'compact-summary')!;
      expect(live.data).toMatchObject({ operationId: lives[0].id });
      const disk = await store.readEventsAsync('s', root);
      const index = disk.findIndex(e => e.uuid === live.uuid);
      expect(index).toBeGreaterThan(0);
      const saved = disk[index];
      expect(saved.data).not.toHaveProperty('operationId');
      expect(live.data).toMatchObject(saved.data);
      const record = (saved as any).data.compactionRecord;
      expect(record.sourceDigest).toBe(compactionSourceDigest(disk.slice(0, index), (saved as any).data.summary, record));
    } finally {
      await host.destroyAll();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
    }
  });
  it('retains optional args in native action, with bare /compact unchanged and CC PTY unchanged', () => {
    const input = (raw: string) => dispatchSlashCommand({ raw, sessionId: 's', view: 'chat', files: [],
      dispatch: vi.fn(), timeline: [], callbacks: {} } as any);
    expect(input('/compact').nativeAction).toEqual({ kind: 'compact' });
    expect(input('/compact emphasize OpenAPI types').nativeAction).toEqual({ kind: 'compact', focus: 'emphasize OpenAPI types' });
    expect(input('/compact emphasize OpenAPI types')).toMatchObject({ alsoSendToPty: '/compact emphasize OpenAPI types\r' });
  });

  it('forwards focus through renderer action and host without changing bare calls', async () => {
    const compact = vi.fn(async () => ({ ok: true }));
    const previous = (globalThis as any).window;
    (globalThis as any).window = { claude: { native: { compact } } };
    try {
      const deps = { sessionId: 's', dispatch: vi.fn() };
      expect(await runNativeSlashAction({ kind: 'compact', focus: 'remember tests' }, deps)).toBe(true);
      expect(await runNativeSlashAction({ kind: 'compact' }, deps)).toBe(true);
      expect(compact.mock.calls).toEqual([['s', 'remember tests'], ['s', undefined]]);
    } finally { (globalThis as any).window = previous; }
    const compactNow = vi.fn(async () => ({ ok: true }));
    const fake = { entryReady: (NativeSessionHost.prototype as any).entryReady, aboutToSend: (NativeSessionHost.prototype as any).aboutToSend, emit: vi.fn(), live: new Map([['s', { inFlight: false, queue: [], session: { compactNow } }]]), history: { publish: vi.fn() }, deliveries: { hasWaiting: () => false, kickIdle: vi.fn() } };
    await NativeSessionHost.prototype.compact.call(fake as any, 's', 'remember tests');
    await NativeSessionHost.prototype.compact.call(fake as any, 's');
    expect(compactNow.mock.calls).toEqual([['remember tests', undefined], [undefined, undefined]]);
  });

  it('does not let a record-host IPC refusal dispatch anonymous spinner cleanup', async () => {
    const previous = (globalThis as any).window;
    (globalThis as any).window = { claude: { capabilities: { sessionRecord: true }, native: { compact: vi.fn(async () => ({ ok: false, reason: 'turn-in-flight' })) } } };
    try {
      const dispatch = vi.fn();
      expect(await runNativeSlashAction({ kind: 'compact' }, { sessionId: 's', dispatch })).toBe(false);
      // "still working" is a can't-do-now notice: it is in that chat's strip, and draws no failure card (waiting-notice T2).
      expect(dispatch).not.toHaveBeenCalled();
      expect(getChatNotice('s')?.text).toContain('still working');
      clearChatNotice('s');
    } finally { (globalThis as any).window = previous; }
  });

  it('a connection lost while it compacts is not called a failure: no card, whatever the computer then says comes with its record', async () => {
    const previous = (globalThis as any).window;
    const lost = Object.assign(new Error('Lost the connection before the computer answered.'), { outcomeUnknown: true });
    const compact = vi.fn().mockRejectedValue(lost);
    (globalThis as any).window = { claude: { capabilities: { sessionRecord: true }, native: { compact } } };
    try {
      const dispatch = vi.fn();
      expect(await runNativeSlashAction({ kind: 'compact' }, { sessionId: 's', dispatch })).toBe(false);
      expect(dispatch).not.toHaveBeenCalled();
      (globalThis as any).window.claude.capabilities.sessionRecord = false; // an older computer: the spinner ends with "may have failed"
      await runNativeSlashAction({ kind: 'compact' }, { sessionId: 's', dispatch });
      expect(dispatch.mock.calls.map(([a]) => a.type)).toEqual(['COMPACTION_COMPLETE']);
      (globalThis as any).window.claude.capabilities.sessionRecord = true;
      compact.mockRejectedValue(new Error('refused')); // any other rejection is still told
      await runNativeSlashAction({ kind: 'compact' }, { sessionId: 's', dispatch });
      expect(dispatch).toHaveBeenCalledWith({ type: 'CONTROL_FAILURE_CARD', sessionId: 's', op: 'compact', detail: 'refused' });
    } finally { (globalThis as any).window = previous; }
  });

  it('scopes legacy IPC cleanup to the captured pending card', async () => {
    const previous = (globalThis as any).window;
    (globalThis as any).window = { claude: { capabilities: { sessionRecord: false }, native: { compact: vi.fn(async () => ({ ok: false, reason: 'interrupted' })) } } };
    try {
      const dispatch = vi.fn();
      await runNativeSlashAction({ kind: 'compact' }, { sessionId: 's', dispatch, compactionOperationId: 'legacy-card' });
      expect(dispatch).toHaveBeenCalledWith({ type: 'COMPACTION_CANCELLED', sessionId: 's', operationId: 'legacy-card' });
    } finally { (globalThis as any).window = previous; }
  });

  it('tells the user when a summary fails', async () => {
    const previous = (globalThis as any).window;
    (globalThis as any).window = { claude: { native: { compact: vi.fn(async () => ({ ok: false, reason: 'summary-failed' })) } } };
    try {
      const dispatch = vi.fn();
      expect(await runNativeSlashAction({ kind: 'compact' }, { sessionId: 's', dispatch })).toBe(false);
      expect(dispatch).toHaveBeenCalledWith({ type: 'CONTROL_FAILURE_CARD', sessionId: 's', op: 'compact', why: 'summary-failed' });
      // The words on that card claim nothing was trimmed.
      expect(controlFailureWords('compact', 'summary-failed')).toContain('left intact');
      expect(controlFailureWords('compact', 'summary-failed')).not.toMatch(/trimmed|freed space/i);
    } finally { (globalThis as any).window = previous; }
  });

  it('Try again on the card removes it once the command works, and keeps it while it still fails', async () => {
    const previous = (globalThis as any).window;
    const compact = vi.fn(async () => ({ ok: false, reason: 'error', detail: 'model unavailable' }) as any);
    (globalThis as any).window = { claude: { capabilities: { sessionRecord: true }, native: { compact } } };
    try {
      let state = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: 's' });
      const dispatch = (a: any) => { state = chatReducer(state, a); };
      dispatch({ type: 'CONTROL_FAILURE_CARD', sessionId: 's', op: 'compact', detail: 'model unavailable' });
      expect(await retryControlFailure('s', 'compact', dispatch)).toBe(false);
      expect(state.get('s')!.timeline.map(e => e.kind)).toEqual(['control-failure']);
      compact.mockResolvedValueOnce({ ok: true } as any);
      expect(await retryControlFailure('s', 'compact', dispatch)).toBe(true);
      expect(state.get('s')!.timeline).toEqual([]);
    } finally { (globalThis as any).window = previous; }
  });

  it.each(['compact', 'clear'] as const)('Try again pressed while disconnected asks for nothing: the %s card stays and the app says why', async (op) => {
    const previous = (globalThis as any).window;
    const command = vi.fn(async () => ({ ok: true }));
    const said: string[] = [];
    (globalThis as any).window = {
      claude: { capabilities: { sessionRecord: true }, native: { [op]: command }, session: { canSend: () => false } },
      dispatchEvent: (e: CustomEvent) => { said.push(e.detail.message); return true; },
    };
    try {
      const dispatch = vi.fn();
      expect(await retryControlFailure('s', op, dispatch)).toBe(false);
      expect(command).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
      expect(said).toHaveLength(1);
    } finally { (globalThis as any).window = previous; }
  });

  it('refuses a send while a manual summary is running instead of acknowledging and losing it', async () => {
    let finish!: (result: { ok: true }) => void;
    const compactNow = vi.fn(() => new Promise<{ ok: true }>(resolve => { finish = resolve; }));
    const entry = { inFlight: false, queue: [], session: { compactNow } };
    const fake = { entryReady: (NativeSessionHost.prototype as any).entryReady, aboutToSend: (NativeSessionHost.prototype as any).aboutToSend, startTurns: (NativeSessionHost.prototype as any).startTurns, emit: vi.fn(), live: new Map([['s', entry]]), history: { publish: vi.fn() }, runTurns: vi.fn(async () => {}), deliveries: { hasWaiting: () => false, kickIdle: vi.fn() } };
    const pending = NativeSessionHost.prototype.compact.call(fake as any, 's');
    expect(NativeSessionHost.prototype.send.call(fake as any, 's', 'a new message')).toEqual({ status: 'failed', reason: 'compacting' });
    expect(await NativeSessionHost.prototype.compact.call(fake as any, 's')).toEqual({ ok: false, reason: 'turn-in-flight' });
    expect(fake.emit.mock.calls.filter(([kind]) => kind === 'compaction')).toEqual([
      ['compaction', expect.objectContaining({ sessionId: 's', phase: 'start', id: expect.any(String), startedAt: expect.any(Number) })],
    ]);
    finish({ ok: true });
    expect(await pending).toEqual({ ok: true });
    expect(NativeSessionHost.prototype.send.call(fake as any, 's', 'a new message')).toEqual({ status: 'sent' });
  });

  it('does not let clear, a skill or idle delivery enter a manual summary', async () => {
    let finish!: (result: { ok: true }) => void;
    const entry = { inFlight: false, queue: [], session: { compactNow: vi.fn(() => new Promise<{ ok: true }>(resolve => { finish = resolve; })), clearHistory: vi.fn() } };
    const fake = { entryReady: (NativeSessionHost.prototype as any).entryReady, aboutToSend: (NativeSessionHost.prototype as any).aboutToSend, emit: vi.fn(), live: new Map([['s', entry]]), history: { publish: vi.fn() }, deliveries: { hasWaiting: () => true, kickIdle: vi.fn() } };
    const pending = NativeSessionHost.prototype.compact.call(fake as any, 's');
    expect(NativeSessionHost.prototype.clear.call(fake as any, 's')).toEqual({ ok: false, reason: 'turn-in-flight' });
    expect(entry.session.clearHistory).not.toHaveBeenCalled();
    expect(fake.history.publish).not.toHaveBeenCalled();
    expect(await NativeSessionHost.prototype.invokeSkill.call(fake as any, 's', 'some-skill')).toEqual({ ok: false, reason: 'turn-in-flight' });
    expect(NativeSessionHost.prototype.isIdle.call(fake as any, 's')).toBe(false);
    finish({ ok: true });
    await pending;
    expect(fake.deliveries.kickIdle).toHaveBeenCalledWith('s');
  });

  it('publishes no lifecycle when a real reply is in flight', async () => {
    const fake = { entryReady: (NativeSessionHost.prototype as any).entryReady, aboutToSend: (NativeSessionHost.prototype as any).aboutToSend, emit: vi.fn(), live: new Map([['s', { inFlight: true, queue: [] }]]) };
    expect(await NativeSessionHost.prototype.compact.call(fake as any, 's')).toEqual({ ok: false, reason: 'turn-in-flight' });
    expect(fake.emit).not.toHaveBeenCalled();
  });

  it.each(['interrupted', 'summary-failed', 'nothing-to-compact', 'turn-in-flight'])('ends only the operation it started on %s', async reason => {
    const fake = { entryReady: (NativeSessionHost.prototype as any).entryReady, aboutToSend: (NativeSessionHost.prototype as any).aboutToSend, emit: vi.fn(), live: new Map([['s', { inFlight: false, queue: [], session: { compactNow: async () => ({ ok: false, reason }) } }]]), deliveries: { hasWaiting: () => false, kickIdle: vi.fn() } };
    await NativeSessionHost.prototype.compact.call(fake as any, 's');
    const calls = fake.emit.mock.calls.map(([, e]) => e);
    expect(calls).toEqual([
      expect.objectContaining({ phase: 'start', id: expect.any(String), startedAt: expect.any(Number) }),
      { sessionId: 's', phase: 'end', id: calls[0].id, outcome: reason === 'summary-failed' ? 'failed' : 'cancelled' },
    ]);
  });

  it('does not publish accepted history when manual compaction refuses without a rewrite', async () => {
    const compactNow = vi.fn(async () => ({ ok: false, reason: 'summary-failed' }));
    const fake = { entryReady: (NativeSessionHost.prototype as any).entryReady, aboutToSend: (NativeSessionHost.prototype as any).aboutToSend, emit: vi.fn(), live: new Map([['s', { inFlight: false, queue: [], session: { compactNow } }]]), history: { publish: vi.fn() }, deliveries: { hasWaiting: () => false, kickIdle: vi.fn() } };
    expect(await NativeSessionHost.prototype.compact.call(fake as any, 's')).toEqual({ ok: false, reason: 'summary-failed' });
    expect(fake.history.publish).not.toHaveBeenCalled();
  });
});
