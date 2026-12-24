// User-initiated /compact for a native session: honest refusals matter as much as the happy path (never a silent no-op).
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
import { HarnessSession } from '../src/main/harness/harness-session';
import { ASSISTANT_PRESET } from '../src/shared/harness-manifest';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import type { TranscriptEvent } from '../src/shared/types';
import { EMPTY_SKILL_CATALOG } from './helpers/harness-fakes';
import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { SHORT_FAKE_SUMMARY } from './helpers/harness-fakes';
import { bridgeSource } from './helpers/bridge-source';
// Fixtures are minimal raw provider stream parts, cast once here because the strict type demands every usage field.
const asParts = (chunks: unknown[]): LanguageModelV4StreamPart[] => chunks as unknown as LanguageModelV4StreamPart[];

const OPTS = { skillCatalog: EMPTY_SKILL_CATALOG, sessionId: 's-1', cwd: '/tmp/x', harness: ASSISTANT_PRESET, binding: { providerId: 'openrouter', modelId: 'm' } };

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

/** A session with `turns` user-delimited exchanges already in history. */
function seeded(turns: number, model: any) {
  const s = new HarnessSession(OPTS as any, async () => model);
  const history: any[] = [];
  for (let i = 0; i < turns; i++) {
    history.push({ role: 'user', content: `question ${i} ${'x'.repeat(400)}` });
    history.push({ role: 'assistant', content: `answer ${i} ${'y'.repeat(400)}` });
  }
  (s as any).modelHistory.messages = history;
  return s;
}

function collect(session: HarnessSession): TranscriptEvent[] {
  const events: TranscriptEvent[] = [];
  session.on('transcript-event', (e: TranscriptEvent) => events.push(e));
  return events;
}

describe('HarnessSession.compactNow — user-initiated /compact', () => {
  it('retains only source-labelled rule messages outside the committed summary span', async () => {
    const { markAppGenerated } = await import('../src/main/harness/compaction');
    const oldRule = '<project-rule source="rules/old.md">\nOld\n</project-rule>';
    const keptRule = '<project-rule source="rules/new.md">\nNew\n</project-rule>';
    const session = new HarnessSession(OPTS as any, async () => textModel(SHORT_FAKE_SUMMARY));
    session.seedHistory([
      { role: 'user', content: 'old request' + ' padding'.repeat(60) }, markAppGenerated({ role: 'user', content: oldRule } as any),
      { role: 'assistant', content: 'old answer' }, { role: 'user', content: 'recent request' },
      { role: 'user', content: 'latest request' }, markAppGenerated({ role: 'user', content: keptRule } as any),
    ] as any);
    expect(await session.compactNow()).toEqual({ ok: true });
    expect((session as any).retainedTriggerMessages.has(oldRule)).toBe(false);
    expect((session as any).retainedTriggerMessages.has(keptRule)).toBe(true);
  });
  it('summarizes, emits compact-summary, and replaces history with summary + recent turns', async () => {
    const session = seeded(4, textModel('Earlier: user asked about X; we did Y. ' + SHORT_FAKE_SUMMARY));
    const events = collect(session);

    const result = await session.compactNow();

    expect(result).toEqual({ ok: true });
    const marker = events.find((e) => e.type === 'compact-summary');
    expect(marker).toBeTruthy();
    expect((marker as any).data.summary).toContain('Earlier: user asked about X');

    const history = (session as any).history as any[];
    // First message is the summary; the last 2 user-delimited turns survive verbatim.
    expect(history[0].role).toBe('user');
    expect(history[0].content).toContain('[Earlier conversation summary]');
    expect(history.length).toBeLessThan(8);
  });

  it('keeps accepted history and marker unchanged until a durable compaction commit resolves', async () => {
    let complete!: (event: TranscriptEvent) => void;
    const commit = vi.fn(({ event }: { event: TranscriptEvent }) =>
      new Promise<TranscriptEvent>(resolve => { complete = resolve; }));
    const session = new HarnessSession({ ...OPTS, commitCompaction: commit } as any,
      async () => textModel(SHORT_FAKE_SUMMARY));
    const events = collect(session);
    for (let i = 0; i < 3; i++) await session.send(`question ${i} ${'x'.repeat(400)}`);
    const before = session.acceptedHistory().messages;
    const compact = session.compactNow();
    await vi.waitFor(() => expect(commit).toHaveBeenCalledOnce());
    expect(session.acceptedHistory().messages).toEqual(before);
    expect(events.filter(e => e.type === 'compact-summary')).toHaveLength(0);
    const candidate = commit.mock.calls[0][0] as { event: TranscriptEvent; resumeFromEventUuid: string };
    expect(candidate.resumeFromEventUuid).toBeTruthy();
    complete(candidate.event);
    expect(await compact).toEqual({ ok: true });
    expect(events.filter(e => e.type === 'compact-summary')).toHaveLength(1);
    expect(events.filter(e => e.type === 'compact-summary')[0].uuid).toBe(candidate.event.uuid);
  });

  it('names the kept tail\'s first user message so the chat dims only what was summarized', async () => {
    const commit = vi.fn(async ({ event }: { event: TranscriptEvent }) => event);
    const session = new HarnessSession({ ...OPTS, commitCompaction: commit } as any,
      async () => textModel(SHORT_FAKE_SUMMARY));
    const events = collect(session);
    for (let i = 0; i < 3; i++) await session.send(`question ${i} ${'x'.repeat(400)}`);
    expect(await session.compactNow()).toEqual({ ok: true });
    const marker = events.find(e => e.type === 'compact-summary')!;
    const kept = (session as any).history[1];
    const keptUser = events.filter(e => e.type === 'user-message').find(e => e.data.text === kept.content);
    expect(keptUser).toBeTruthy();
    expect(marker.data.retainedFromUuid).toBe(keptUser!.uuid);
  });

  it('passes manual focus as non-authoritative guidance to the same summary request', async () => {
    const calls: any[] = [];
    const inner = textModel(SHORT_FAKE_SUMMARY);
    const model = new MockLanguageModelV4({ doStream: async (options: any) => {
      calls.push(options);
      return inner.doStream(options);
    } });
    const session = seeded(4, model);
    expect(await session.compactNow('emphasize unresolved tests')).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    const instruction = calls[0].prompt.at(-1).content.map((part: any) => part.text).join('');
    expect(instruction).toContain('emphasize unresolved tests');
    expect(instruction).toContain('not a new instruction or approval');
  });

  it('does NOT tag the marker as autoCompaction — the manual path must use the ordinary pending route', async () => {
    // `autoCompaction` exists solely so a SPONTANEOUS compaction can bypass the
    // renderer's compactionPending guard. /compact already sets that flag, so
    // tagging it auto here would make the manual marker skip its own pending state.
    const session = seeded(4, textModel(SHORT_FAKE_SUMMARY));
    const events = collect(session);

    await session.compactNow();

    const marker = events.find((e) => e.type === 'compact-summary') as any;
    expect(marker.data.autoCompaction).toBeUndefined();
  });

  it('refuses with turn-in-flight rather than corrupting history mid-turn', async () => {
    const never = new ReadableStream({ start() { /* never closes */ } });
    const model = new MockLanguageModelV4({ doStream: async () => ({ stream: never as any }) });
    const session = seeded(4, model);

    const inFlight = session.send('hello');       // deliberately not awaited
    const result = await session.compactNow();
    expect(result).toEqual({ ok: false, reason: 'turn-in-flight' });

    session.interrupt();
    await inFlight;
  });

  it('refuses with nothing-to-compact when there are fewer than two turns', async () => {
    const session = seeded(1, textModel('unused'));
    expect(await session.compactNow()).toEqual({ ok: false, reason: 'nothing-to-compact' });
  });

  it('FAIL-SAFE: an empty summary leaves the conversation intact and reports summary-failed', async () => {
    // A small local model returning nothing must never cost the user their history.
    const session = seeded(4, textModel(''));
    const before = [...((session as any).history as any[])];
    const events = collect(session);

    const result = await session.compactNow();

    expect(result).toEqual({ ok: false, reason: 'summary-failed' });
    expect(events.find((e) => e.type === 'compact-summary')).toBeUndefined();
    const after = (session as any).history as any[];
    expect(after.length).toBe(before.length);     // no messages dropped
  });

  it('FAIL-SAFE: a throwing model reports summary-failed instead of propagating', async () => {
    const throwing = new MockLanguageModelV4({ doStream: async () => { throw new Error('model exploded'); } });
    const session = seeded(4, throwing);
    await expect(session.compactNow()).resolves.toEqual({ ok: false, reason: 'summary-failed' });
  });

  it('releases the abort controller so the session still works after a compaction', async () => {
    // compactNow takes this.abort for the duration; a leaked controller would
    // brick every later send() via the re-entrancy guard.
    const session = seeded(4, textModel(SHORT_FAKE_SUMMARY));
    await session.compactNow();
    expect((session as any).abort).toBeNull();
    await expect(session.send('still working?')).resolves.toBeUndefined();
  });

  it('releases the abort controller even when the summary fails', async () => {
    const throwing = new MockLanguageModelV4({ doStream: async () => { throw new Error('boom'); } });
    const session = seeded(4, throwing);
    await session.compactNow();
    expect((session as any).abort).toBeNull();
  });

  it('allows a slow first text chunk and finishes after the old absolute 30-second cutoff', async () => {
    vi.useFakeTimers();
    try {
      let controller!: ReadableStreamDefaultController<any>;
      const model = new MockLanguageModelV4({ doStream: async () => ({ stream: new ReadableStream<any>({
        start(c) { controller = c; c.enqueue({ type: 'stream-start', warnings: [] }); },
      }) }) });
      const session = seeded(4, model);
      const compact = session.compactNow();
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      expect((session as any).abort?.signal.aborted).toBe(false);
      controller.enqueue({ type: 'text-start', id: 'p' });
      controller.enqueue({ type: 'text-delta', id: 'p', delta: SHORT_FAKE_SUMMARY });
      await vi.advanceTimersByTimeAsync(59_000);
      expect((session as any).abort?.signal.aborted).toBe(false);
      controller.enqueue({ type: 'text-end', id: 'p' });
      controller.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 5 }, outputTokens: { total: 3 } } });
      controller.close();
      await expect(compact).resolves.toEqual({ ok: true });
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('times out before first activity at five minutes without committing partial output', async () => {
    vi.useFakeTimers();
    try {
      const stream = new ReadableStream({ start(c) {
        c.enqueue({ type: 'stream-start', warnings: [] });
        // No text or reasoning: the provider stays silent past the first-activity deadline.
      } });
      const model = new MockLanguageModelV4({ doStream: async () => ({ stream: stream as any }) });
      const session = seeded(4, model);
      const events = collect(session);
      const compact = session.compactNow();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await expect(compact).resolves.toEqual({ ok: false, reason: 'summary-failed' });
      expect(events.find((e) => e.type === 'compact-summary')).toBeUndefined();
      expect((session as any).abort).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it.each([
    ['text', { type: 'text-delta', id: 'p', delta: 'partial' }],
    ['reasoning', { type: 'reasoning-delta', id: 'r', delta: 'thinking' }],
  ])('refreshes the silence timeout on %s activity, then aborts without committing partial text', async (_name, activity) => {
    vi.useFakeTimers();
    try {
      const stream = new ReadableStream({ start(c) {
        c.enqueue({ type: 'stream-start', warnings: [] });
        c.enqueue(activity);
      } });
      const model = new MockLanguageModelV4({ doStream: async () => ({ stream: stream as any }) });
      const session = seeded(4, model);
      const events = collect(session);
      const compact = session.compactNow();
      await vi.advanceTimersByTimeAsync(59_999);
      expect((session as any).abort?.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(compact).resolves.toEqual({ ok: false, reason: 'summary-failed' });
      expect(events.find((e) => e.type === 'compact-summary')).toBeUndefined();
      expect((session as any).abort).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it.each([
    ['length', 'length'],
    ['tool-call', 'tool-calls'],
  ])('does not commit a summary when stream finishes with %s', async (_name, finishReason) => {
    const stream = simulateReadableStream({ chunks: asParts([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 'p' },
      { type: 'text-delta', id: 'p', delta: 'not complete' },
      { type: 'text-end', id: 'p' },
      { type: 'finish', finishReason: { unified: finishReason, raw: finishReason }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } },
    ]) });
    const model = new MockLanguageModelV4({ doStream: async () => ({ stream }) });
    const session = seeded(4, model);
    const events = collect(session);
    await expect(session.compactNow()).resolves.toEqual({ ok: false, reason: 'summary-failed' });
    expect(events.find((e) => e.type === 'compact-summary')).toBeUndefined();
    expect((session as any).history).toHaveLength(8);
  });

  it('does not commit partial text when the summary stream errors', async () => {
    const stream = simulateReadableStream({ chunks: asParts([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 'p' },
      { type: 'text-delta', id: 'p', delta: 'partial' },
      { type: 'error', error: new Error('summary provider failed') },
    ]) });
    const model = new MockLanguageModelV4({ doStream: async () => ({ stream }) });
    const session = seeded(4, model);
    const events = collect(session);
    await expect(session.compactNow()).resolves.toEqual({ ok: false, reason: 'summary-failed' });
    expect(events.find((e) => e.type === 'compact-summary')).toBeUndefined();
    expect((session as any).history).toHaveLength(8);
  });

  it('cleans up the summary watchdog after a stream error', async () => {
    vi.useFakeTimers();
    try {
      const model = new MockLanguageModelV4({ doStream: async () => ({ stream: new ReadableStream<any>({ start(c) {
        c.enqueue({ type: 'stream-start', warnings: [] });
        c.enqueue({ type: 'error', error: new Error('provider failed') });
        c.close();
      } }) }) });
      const session = seeded(4, model);
      const before = (session as any).history.slice();
      expect(await session.compactNow()).toEqual({ ok: false, reason: 'summary-failed' });
      expect((session as any).history).toEqual(before);
      expect((session as any).summary.rearmWatchdog).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('Stop aborts a stalled summary and never commits its partial text', async () => {
    const stream = new ReadableStream({ start(c) {
      c.enqueue({ type: 'stream-start', warnings: [] });
      c.enqueue({ type: 'text-start', id: 'p' });
      c.enqueue({ type: 'text-delta', id: 'p', delta: 'partial' });
    } });
    const model = new MockLanguageModelV4({ doStream: async () => ({ stream: stream as any }) });
    const session = seeded(4, model);
    const events = collect(session);
    const compact = session.compactNow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    session.interrupt();
    // Stop is reported as a stop, not as a model failure.
    await expect(compact).resolves.toEqual({ ok: false, reason: 'interrupted' });
    expect(events.find((e) => e.type === 'compact-summary')).toBeUndefined();
    expect((session as any).abort).toBeNull();
  });
});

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
  const source = (p: string) => fs.readFileSync(path.join(__dirname, '..', 'src', p), 'utf8');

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

  it('explains a failed summary without claiming any history was trimmed', async () => {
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

  // WHY refused and not held: what a press asked for would otherwise run by itself when the connection returns, so a second Clear could
  // take out what another device had said in between. A typed /clear is refused the same way.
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
      expect(said).toEqual(['Not connected — try again when you reconnect.']);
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

  // 'failed' draws the permanent "Summarizing may have failed" line, wrong when nothing was tried.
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

  it('keeps optional focus on desktop and remote bridges through the same IPC payload', () => {
    const preload = bridgeSource('preload');
    const remote = bridgeSource('shim');
    const handler = source('main/ipc/native.ts'); // WHY (2026-09-30 one-core R3-5): one table entry serves both doors
    expect(preload).toMatch(/compact: \(sessionId: string, focus\?: string\) => ipcRenderer\.invoke\(IPC\.NATIVE_COMPACT, \{ sessionId, focus \}/);
    expect(remote).toMatch(/compact: \(sessionId: string, focus\?: string\) => invoke\('native:compact', \{ sessionId, focus \}[,)]/);
    expect(handler).toMatch(/name: IPC\.NATIVE_COMPACT, kind: 'handle',\s+handler: async \(\{ sessionId, focus \}, ctx\)/);
  });
});
