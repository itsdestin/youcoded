import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AcceptedHistoryStore, type AcceptedHistoryProposal } from '../src/main/harness/accepted-history-store';
import { imageCollapsedToolResultText, isAppGenerated, markAppGenerated, summaryProvenanceNote, prunedToolResultText } from '../src/main/harness/compaction';
import type { PersistedEventReference } from '../src/main/harness/session-store';
import { imageNote } from '../src/main/harness/image-support';
import { IMAGE_LIMITS_OPENAI } from '../src/main/harness/capability-profile';
import { pngHeader } from './helpers/image-fixtures';

// Pass-through fs whose sync reads are RECORDED while `watch.on` is set — how the
// B8 test proves publish()/restore() make no blocking read (vi.spyOn cannot patch
// the module namespace the store imports).
const watch = vi.hoisted(() => ({ on: false, calls: [] as string[] }));
vi.mock('fs', async (orig) => {
  const real = await orig() as typeof import('fs');
  const wrap = <T extends (...args: any[]) => any>(name: string, fn: T) =>
    ((...args: any[]) => { if (watch.on) watch.calls.push(`${name}(${String(args[0])})`); return fn(...args); }) as T;
  const patched = { ...real, readFileSync: wrap('readFileSync', real.readFileSync), statSync: wrap('statSync', real.statSync) };
  return { ...patched, default: patched };
});

const sessionId = 'private-session';
const binding = 'chatgpt\u0000gpt-5\u0000account-hash\u00007';
const assemblyDigest = 'assembly-v1';

type Fixture = { type: string; sessionId: string; uuid: string; data: Record<string, any> };

const COALESCED = new Set(['assistant-text', 'assistant-thinking']);

/** Mirrors SessionStore.append's reference bookkeeping exactly: a coalesced
 *  delta anchors a [start,end) slice of the persisted part text, every other
 *  event anchors its whole persisted data blob. */
function refFor(event: Fixture): PersistedEventReference {
  return COALESCED.has(event.type) && event.data?.partId
    ? { eventUuid: event.uuid, anchorUuid: event.uuid, type: event.type as any, partId: String(event.data.partId), start: 0, end: String(event.data.text ?? '').length }
    : { eventUuid: event.uuid, anchorUuid: event.uuid, type: event.type as any, start: 0, end: JSON.stringify(event.data ?? {}).length };
}

describe('AcceptedHistoryStore', () => {
  let root: string;
  let transcript: string;
  let store: AcceptedHistoryStore;

  const base: Fixture[] = [
    { type: 'user-message', sessionId, uuid: 'u1', data: { text: 'hello' } },
    { type: 'assistant-thinking', sessionId, uuid: 'r1', data: { partId: 'reasoning-0', text: 'summary' } },
    { type: 'assistant-text', sessionId, uuid: 'a1', data: { partId: 'text-0', text: 'answer' } },
    { type: 'turn-complete', sessionId, uuid: 'done', data: {} },
  ];

  function writeTranscript(events: Fixture[]): void {
    fs.writeFileSync(transcript, [JSON.stringify({ v: 1, sessionId }), ...events.map(e => JSON.stringify(e)), ''].join('\n'));
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-accepted-history-'));
    transcript = path.join(root, 'native', 'session.jsonl');
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    writeTranscript(base);
    store = new AcceptedHistoryStore(path.join(root, 'electron-user-data'));
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

  function proposal(overrides: Partial<AcceptedHistoryProposal> = {}): AcceptedHistoryProposal {
    return {
      sessionId,
      transcriptPath: transcript,
      binding,
      assemblyDigest,
      revision: store.currentRevision(sessionId),
      references: base.slice(0, 3).map(refFor),
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: [
          { type: 'reasoning', text: 'summary', providerOptions: { openai: { itemId: 'rs_1', reasoningEncryptedContent: 'PRIVATE_SENTINEL' } } },
          { type: 'text', text: 'answer', providerOptions: { openai: { itemId: 'msg_1', phase: 'final_answer' } } },
        ] },
      ] as any,
      ...overrides,
    };
  }

  /** Publish `input` at a fresh revision and return what a later restore sees. */
  async function roundTrip(input: Partial<AcceptedHistoryProposal>): Promise<any> {
    const revision = await store.invalidate(sessionId, 'history-mutation');
    const published = await store.publish(proposal({ ...input, revision }));
    if (!published.ok) return published;
    return store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest });
  }

  function sidecar(): string {
    return fs.readFileSync(store.manifestPath(sessionId), 'utf8');
  }

  /** Every JSON key path in the manifest whose string value contains `marker`, so a
   *  privacy test can assert WHERE a kept string lives, not just that it appears. */
  function markerPaths(value: unknown, marker: string, trail: string[] = []): string[][] {
    if (typeof value === 'string') return value.includes(marker) ? [trail] : [];
    if (Array.isArray(value)) return value.flatMap((item, index) => markerPaths(item, marker, [...trail, String(index)]));
    if (value && typeof value === 'object') return Object.entries(value).flatMap(([key, item]) => markerPaths(item, marker, [...trail, key]));
    return [];
  }

  it('publishes references to exact transcript content and restores private metadata without duplicating transcript text', async () => {
    const revision = await store.invalidate(sessionId, 'history-mutation');
    await expect(store.publish({ ...proposal(), revision })).resolves.toEqual({ ok: true });

    expect(sidecar()).toContain('PRIVATE_SENTINEL');
    expect(sidecar()).not.toContain('"text":"hello"');
    expect(sidecar()).not.toContain('"text":"answer"');
    // WHY the platform guard: POSIX mode bits do not exist on Windows — stat() there reports
    // 0o666 for every file, so `& 0o077` is never 0 and this assertion failed on every Windows
    // CI run. Owner-only access on Windows would be an ACL, which the store does not set.
    if (process.platform !== 'win32') {
      expect((fs.statSync(path.dirname(store.manifestPath(sessionId))).mode & 0o077)).toBe(0);
      expect((fs.statSync(store.manifestPath(sessionId)).mode & 0o077)).toBe(0);
    }

    expect(await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest }))
      .toEqual({ ok: true, messages: proposal().messages, messageOrigins: [['u1'], null], eventUuids: ['u1', 'r1', 'a1'], revision });
  });

  // 2026-09-27: a transcript that exists but could not be read (a Windows lock,
  // EMFILE) made restore() DELETE the checkpoint as if the transcript were gone.
  it('a transcript it cannot read right now fails the restore but KEEPS the checkpoint', async () => {
    const revision = await store.invalidate(sessionId, 'history-mutation');
    await expect(store.publish({ ...proposal(), revision })).resolves.toEqual({ ok: true });
    const removal = vi.spyOn(store, 'remove');
    const realReadFile = fs.promises.readFile;
    const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation((async (file: any, ...rest: any[]) => {
      if (String(file) === transcript) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      return (realReadFile as any)(file, ...rest);
    }) as any);
    try {
      expect(await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest }))
        .toEqual({ ok: false, reason: 'transcript-unreadable' });
    } finally { spy.mockRestore(); }
    expect(removal).not.toHaveBeenCalled();   // restore() starts a removal synchronously when it retires one
    expect(fs.existsSync(store.manifestPath(sessionId))).toBe(true);
    expect((await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest })).ok).toBe(true);
  });

  it('a transcript that is really gone still retires the checkpoint', async () => {
    const revision = await store.invalidate(sessionId, 'history-mutation');
    await expect(store.publish({ ...proposal(), revision })).resolves.toEqual({ ok: true });
    fs.rmSync(transcript);
    expect(await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest }))
      .toEqual({ ok: false, reason: 'missing-transcript' });
    await vi.waitFor(() => expect(fs.existsSync(store.manifestPath(sessionId))).toBe(false));
  });

  it('returns the recorded transformation so a restored session keeps its summary anchor', async () => {
    const events: Fixture[] = [
      { type: 'compact-summary', sessionId, uuid: 'c1', data: { summary: 'SUMMARY_BODY' } },
      { type: 'skill-invoked', sessionId, uuid: 's1', data: { body: 'SKILL_BODY', args: 'SKILL_ARGS' } },
    ];
    writeTranscript(events);
    const restored = await roundTrip({
      references: events.map(refFor),
      messages: [
        { role: 'user', content: '[Earlier conversation summary]\nSUMMARY_BODY' },
        { role: 'user', content: 'SKILL_BODY\n\nSKILL_ARGS' },
      ] as any,
      transformation: { kind: 'summary', summaryEventUuid: 'c1' },
    });
    expect(restored.messages.map(isAppGenerated)).toEqual([true, true]);
    expect(summaryProvenanceNote(restored.messages)).toContain('"SKILL_BODY SKILL_ARGS"');
    expect(sidecar()).not.toContain('SUMMARY_BODY');
    expect(sidecar()).not.toContain('SKILL_BODY');
    expect(restored).toEqual({
      ok: true,
      eventUuids: ['c1', 's1'],
      messageOrigins: [['c1'], ['s1']],
      revision: store.currentRevision(sessionId),
      transformation: { kind: 'summary', summaryEventUuid: 'c1' },
      messages: [
        { role: 'user', content: '[Earlier conversation summary]\nSUMMARY_BODY' },
        { role: 'user', content: 'SKILL_BODY\n\nSKILL_ARGS' },
      ],
    });
  });

  it('does not bind a retained repeated message to an earlier retired identical anchor', async () => {
    const old = { type: 'user-message', sessionId, uuid: 'before', data: { text: 'repeat' } };
    const kept = { type: 'user-message', sessionId, uuid: 'after', data: { text: 'repeat' } };
    const marker = { type: 'compact-summary', sessionId, uuid: 'sum', data: { summary: 'memory',
      compactionRecord: { v: 1, generation: 1, sourceRevision: 2,
        resumeFrom: refFor(kept), coveredThrough: refFor(old) } } };
    const events = [old, kept, marker];
    writeTranscript(events);
    const restored = await roundTrip({ references: events.map(refFor),
      messages: [{ role: 'user', content: '[Earlier conversation summary]\nmemory' },
        { role: 'user', content: 'repeat' }] as any,
      transformation: { kind: 'summary', summaryEventUuid: 'sum' },
    });
    expect(restored.ok).toBe(true);
    expect(restored.messageOrigins).toEqual([['sum'], ['after']]);
  });

  it('refuses to republish a legacy summary when its accepted list still contains an older identical marker', async () => {
    const earlier = { type: 'compact-summary', sessionId, uuid: 'old-summary', data: { summary: 'same' } };
    const current = { type: 'compact-summary', sessionId, uuid: 'new-summary', data: { summary: 'same' } };
    writeTranscript([earlier, current]);
    const result = await roundTrip({ references: [earlier, current].map(refFor),
      messages: [{ role: 'user', content: '[Earlier conversation summary]\nsame' }] as any,
      transformation: { kind: 'summary', summaryEventUuid: 'new-summary' },
    });
    expect(result).toEqual({ ok: false, reason: 'unreferenced-history' });
  });

  it('rebuilds merged assistant text and an interrupted partial string from consecutive anchors', async () => {
    const events: Fixture[] = [
      { type: 'assistant-text', sessionId, uuid: 'a1', data: { partId: 'text-0', text: 'ans' } },
      { type: 'assistant-text', sessionId, uuid: 'a2', data: { partId: 'text-1', text: 'wer' } },
      { type: 'assistant-text', sessionId, uuid: 'a3', data: { partId: 'text-2', text: 'more' } },
      { type: 'assistant-text', sessionId, uuid: 'a4', data: { partId: 'text-3', text: 'text' } },
    ];
    writeTranscript(events);
    const messages = [
      { role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
      { role: 'assistant', content: 'moretext' },
    ];
    const restored = await roundTrip({ references: events.map(refFor), messages: messages as any });
    expect(sidecar()).toContain('"kind":"concat"');
    expect(sidecar()).not.toContain('answer');
    expect(sidecar()).not.toContain('moretext');
    expect(restored).toEqual({ ok: true, messages, messageOrigins: [['a1', 'a2'], ['a3', 'a4']], eventUuids: ['a1', 'a2', 'a3', 'a4'], revision: store.currentRevision(sessionId) });
  });

  it('rejects a reference set that covers only part of a persisted assistant part', async () => {
    const partial = base.slice(0, 3).map(refFor);
    partial[2] = { ...partial[2], end: 3 };
    const revision = await store.invalidate(sessionId, 'history-mutation');
    await expect(store.publish(proposal({ revision, references: partial })))
      .resolves.toEqual({ ok: false, reason: 'unreferenced-history' });
  });

  it('rejects flushed abandoned retries because only accepted UUID ranges may be referenced', async () => {
    writeTranscript([...base, { type: 'assistant-text', sessionId, uuid: 'abandoned', data: { partId: 'text-9', text: 'abandoned' } }]);
    const revision = await store.invalidate(sessionId, 'history-mutation');
    const bad = proposal({ revision, messages: [{ role: 'assistant', content: [{ type: 'text', text: 'abandoned' }] }] as any });
    await expect(store.publish(bad)).resolves.toEqual({ ok: false, reason: 'unreferenced-history' });
    expect(await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest })).toEqual({ ok: false, reason: 'ineligible' });
  });

  it('keeps the parallel-call wrapper argument string and nothing else: no per-call input, no tool output', async () => {
    const events: Fixture[] = [
      { type: 'tool-use', sessionId, uuid: 't1', data: { toolUseId: 'call_1', toolName: 'Bash', toolInput: { command: 'SECRET_TOOL_INPUT' } } },
      { type: 'tool-result', sessionId, uuid: 't2', data: { toolUseId: 'call_1', toolName: 'Bash', toolResult: 'SECRET_TOOL_OUTPUT' } },
    ];
    writeTranscript(events);
    const wrapper = {
      itemId: 'fc_parallel', toolCallId: 'call_1', toolName: 'Bash',
      input: '{"calls":[{"name":"Bash","arguments":"{\\"command\\":\\"WRAPPER_ARGUMENT_MARKER\\"}"}]}',
      index: 0, count: 1,
    };
    const messages = [
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'call_1', toolName: 'Bash', input: { command: 'SECRET_TOOL_INPUT' }, providerOptions: { openai: { itemId: 'fc_1', parallelToolCall: wrapper } } }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call_1', toolName: 'Bash', output: { type: 'text', value: 'SECRET_TOOL_OUTPUT' }, providerOptions: { openai: { parallelToolCall: wrapper } } }] },
    ];
    const restored = await roundTrip({ references: events.map(refFor), messages: messages as any });

    // The real per-call input and the tool output stay in the transcript only.
    expect(sidecar()).not.toContain('SECRET_TOOL_INPUT');
    expect(sidecar()).not.toContain('SECRET_TOOL_OUTPUT');
    // The one documented exemption: the wrapper's raw argument string is kept, and it
    // may live ONLY under providerOptions.openai.parallelToolCall.input.
    const marked = markerPaths(JSON.parse(sidecar()), 'WRAPPER_ARGUMENT_MARKER');
    expect(marked.length).toBe(2);
    expect(marked.map(p => p.slice(-3).join('.'))).toEqual(['openai.parallelToolCall.input', 'openai.parallelToolCall.input']);
    expect(restored).toEqual({ ok: true, messages, messageOrigins: [null, null], eventUuids: ['t1', 't2'], revision: store.currentRevision(sessionId) });
  });

  it('publishes an empty-summary reasoning part with no transcript reference and restores it byte-for-byte', async () => {
    // WHY: @ai-sdk/openai emits reasoning-start for an encrypted reasoning item that never
    // produces summary text, so `ai` builds a reasoning part whose text is ''. No anchor can
    // ever reproduce an empty target, so before this every such turn published
    // `unreferenced-history` forever and the session could never become durable.
    const events: Fixture[] = [
      { type: 'user-message', sessionId, uuid: 'u1', data: { text: 'hello' } },
      { type: 'assistant-text', sessionId, uuid: 'a1', data: { partId: 'text-0', text: 'answer' } },
    ];
    writeTranscript(events);
    const messages = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: [
        { type: 'reasoning', text: '', providerOptions: { openai: { itemId: 'rs_empty', reasoningEncryptedContent: 'EMPTY_SUMMARY_SENTINEL' } } },
        { type: 'text', text: 'answer', providerOptions: { openai: { itemId: 'msg_1', phase: 'final_answer' } } },
      ] },
    ];
    const restored = await roundTrip({ references: events.map(refFor), messages: messages as any });
    expect(JSON.parse(sidecar()).messages[1].content.parts[0]).toEqual({
      kind: 'empty', field: 'reasoning-text',
      providerOptions: { openai: { itemId: 'rs_empty', reasoningEncryptedContent: 'EMPTY_SUMMARY_SENTINEL' } },
    });
    expect(restored).toEqual({ ok: true, messages, messageOrigins: [['u1'], null], eventUuids: ['u1', 'a1'], revision: store.currentRevision(sessionId) });
  });

  it('lets ONLY reasoning be empty, and only with allowlisted metadata', async () => {
    const events: Fixture[] = [{ type: 'assistant-text', sessionId, uuid: 'a1', data: { partId: 'text-0', text: 'answer' } }];
    writeTranscript(events);
    for (const part of [
      { type: 'text', text: '', providerOptions: { openai: { itemId: 'msg_1', phase: 'final_answer' } } },   // empty visible text is never anchorless
      { type: 'reasoning', text: '', providerOptions: { openai: { reasoningEncryptedContent: 'x', providerExecuted: true } } },  // outside the allowlist
    ]) {
      await expect(roundTrip({ references: events.map(refFor), messages: [{ role: 'assistant', content: [part] }] as any }))
        .resolves.toEqual({ ok: false, reason: 'unreferenced-history' });
    }
  });

  it('leaves no eligibility file behind and finishes the sweep past an undecodable name', async () => {
    const revision = await store.invalidate(sessionId, 'history-mutation');
    await expect(store.publish(proposal({ revision }))).resolves.toEqual({ ok: true });
    const dir = path.dirname(store.manifestPath(sessionId));
    // A name `encodeURIComponent` could never have produced: decodeURIComponent THROWS
    // on it, and that used to abandon the whole sweep at whatever readdir order it hit.
    fs.writeFileSync(path.join(dir, '%E0%A4%A.manifest.json'), '{}');
    // A fence whose manifest never landed — the crash window leaves exactly this.
    fs.writeFileSync(path.join(dir, 'gone.eligibility.json'), JSON.stringify({ v: 1, sessionId: 'gone', revision: 1, eligible: false, reason: 'x' }));

    fs.rmSync(transcript);
    await store.cleanupOrphans();

    // Both orphan pairs are gone; only the entry no session id can name is skipped.
    expect(fs.readdirSync(dir).sort()).toEqual(['%E0%A4%A.manifest.json']);
  });

  it('remove() takes the eligibility fence with the manifest', async () => {
    const revision = await store.invalidate(sessionId, 'history-mutation');
    await expect(store.publish(proposal({ revision }))).resolves.toEqual({ ok: true });
    const dir = path.dirname(store.manifestPath(sessionId));
    expect(fs.readdirSync(dir).sort()).toEqual([`${sessionId}.eligibility.json`, `${sessionId}.manifest.json`]);

    await expect(store.remove(sessionId)).resolves.toEqual({ ok: true });
    expect(fs.readdirSync(dir)).toEqual([]);
    // And the in-memory fence still wins, so a stale in-flight publish cannot land.
    expect(store.currentRevision(sessionId)).toBe(revision + 1);
  });

  it('refuses provider metadata outside the per-kind allowlist instead of copying it', async () => {
    const events: Fixture[] = [{ type: 'tool-use', sessionId, uuid: 't1', data: { toolUseId: 'call_1', toolName: 'Bash', toolInput: {} } }];
    writeTranscript(events);
    const toolCall = (providerOptions: any) => [{ role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'call_1', toolName: 'Bash', input: {}, providerOptions }] }];
    for (const providerOptions of [
      { openai: { itemId: 'fc_1', providerExecuted: true } },                                  // unknown key under openai
      { openai: { parallelToolCall: { itemId: 'fc_1', arguments: 'SMUGGLED' } } },             // unknown key under the wrapper
      { anthropic: { cacheControl: 'ephemeral' } },                                            // unknown provider entirely
    ]) {
      await expect(roundTrip({ references: events.map(refFor), messages: toolCall(providerOptions) as any }))
        .resolves.toEqual({ ok: false, reason: 'unreferenced-history' });
    }

    // Reasoning-only metadata on a plain text part is not that part's allowlist either.
    writeTranscript(base);
    const leaky = proposal().messages as any[];
    await expect(roundTrip({ messages: [leaky[0], { role: 'assistant', content: [{ type: 'text', text: 'answer', providerOptions: { openai: { reasoningEncryptedContent: 'LEAK' } } }] }] as any }))
      .resolves.toEqual({ ok: false, reason: 'unreferenced-history' });
  });

  it('cites the real anchor for a user message preceded by an empty accepted one, never a literal', async () => {
    const events: Fixture[] = [
      { type: 'user-message', sessionId, uuid: 'u-empty', data: { text: '' } },
      { type: 'user-message', sessionId, uuid: 'u-real', data: { text: 'REAL_USER_TEXT' } },
      { type: 'user-message', sessionId, uuid: 'u-next', data: { text: 'SECOND_USER_TEXT' } },
    ];
    writeTranscript(events);
    const messages = [{ role: 'user', content: 'REAL_USER_TEXT' }, { role: 'user', content: 'SECOND_USER_TEXT' }];
    const restored = await roundTrip({ references: events.map(refFor), messages: messages as any });
    // The empty anchor must not be spent as the head of a two-anchor run: that would
    // both copy real user text into the sidecar and burn the anchor the next message needs.
    expect(JSON.parse(sidecar()).messages.map((m: any) => m.content)).toEqual([
      { kind: 'event', uuid: 'u-real', field: 'user-text' },
      { kind: 'event', uuid: 'u-next', field: 'user-text' },
    ]);
    expect(sidecar()).not.toContain('REAL_USER_TEXT');
    expect(restored).toEqual({ ok: true, messages, messageOrigins: [['u-real'], ['u-next']], eventUuids: ['u-empty', 'u-real', 'u-next'], revision: store.currentRevision(sessionId) });
  });

  it('accepts references that tile one persisted part and rejects a gap or an overlap', async () => {
    const events: Fixture[] = [{ type: 'assistant-text', sessionId, uuid: 'a1', data: { partId: 'text-0', text: 'hello' } }];
    writeTranscript(events);
    const messages = [{ role: 'assistant', content: 'hello' }];
    const ref = (start: number, end: number): PersistedEventReference =>
      ({ eventUuid: `delta-${start}-${end}`, anchorUuid: 'a1', type: 'assistant-text' as any, partId: 'text-0', start, end });

    await expect(roundTrip({ references: [ref(0, 3), ref(3, 5)], messages: messages as any }))
      .resolves.toEqual({ ok: true, messages, messageOrigins: [['a1']], eventUuids: ['a1'], revision: store.currentRevision(sessionId) });
    await expect(roundTrip({ references: [ref(0, 2), ref(3, 5)], messages: messages as any }))
      .resolves.toEqual({ ok: false, reason: 'unreferenced-history' });
    await expect(roundTrip({ references: [ref(0, 3), ref(2, 5)], messages: messages as any }))
      .resolves.toEqual({ ok: false, reason: 'unreferenced-history' });
  });

  it('never rejects: an unexpected failure while describing publishes as unreferenced-history', async () => {
    const revision = await store.invalidate(sessionId, 'history-mutation');
    const exploding = [{ role: 'user', get content(): string { throw new Error('boom'); } }];
    await expect(store.publish(proposal({ revision, messages: exploding as any })))
      .resolves.toEqual({ ok: false, reason: 'unreferenced-history' });
  });

  it('refuses a tampered manifest: bad role, bad transformation shape, or a non-text field', async () => {
    const revision = await store.invalidate(sessionId, 'history-mutation');
    await store.publish(proposal({ revision }));
    const original = sidecar();
    const tamper = (mutate: (manifest: any) => void) => {
      const manifest = JSON.parse(original);
      mutate(manifest);
      fs.writeFileSync(store.manifestPath(sessionId), JSON.stringify(manifest));
      return store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest });
    };
    expect(await tamper(m => { m.messages[0].role = 'root'; })).toEqual({ ok: false, reason: 'malformed' });
    expect(await tamper(m => { m.messages[0].appGenerated = true; })).toEqual({ ok: false, reason: 'malformed' });
    expect(await tamper(m => { m.transformation = { kind: 'summary' }; })).toEqual({ ok: false, reason: 'malformed' });
    expect(await tamper(m => { m.transformation = { kind: 'rewritten' }; })).toEqual({ ok: false, reason: 'malformed' });
    expect(await tamper(m => { m.messages[0].content = { kind: 'event', uuid: 'u1', field: 'tool-call' }; })).toEqual({ ok: false, reason: 'malformed' });
  });

  it('re-reads a tool-delivered image by path and refuses a changed one', async () => {
    const image = path.join(root, 'shot.png');
    fs.writeFileSync(image, Buffer.from('pixels-v1'));
    const events: Fixture[] = [
      { type: 'tool-result', sessionId, uuid: 't2', data: { toolUseId: 'call_1', toolName: 'Read', toolResult: 'here it is', images: [image] } },
    ];
    writeTranscript(events);
    const messages = [{ role: 'tool', content: [{
      type: 'tool-result', toolCallId: 'call_1', toolName: 'Read',
      output: { type: 'content', value: [
        { type: 'text', text: 'here it is' },
        { type: 'file', mediaType: 'image/png', data: { type: 'data', data: fs.readFileSync(image) }, filename: 'shot.png' },
      ] },
    }] }];
    const restored = await roundTrip({ references: events.map(refFor), messages: messages as any });
    expect(restored).toEqual({ ok: true, messages, messageOrigins: [['t2']], eventUuids: ['t2'], revision: store.currentRevision(sessionId) });

    fs.writeFileSync(image, Buffer.from('pixels-v2'));
    expect(await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest })).toEqual({ ok: false, reason: 'image-mismatch' });
  });

  it('publish and restore of an image-bearing history make no synchronous file read (blocking-calls B8)', async () => {
    // WHY: publish() runs at every turn boundary and restore() on every Resume;
    // both used to stat/read attachments, tool images and the transcript with
    // *Sync calls, freezing every window. The attachment AND two tool images
    // here also exercise publish's describe → read-missing → describe-again loop.
    const a = path.join(root, 'a.png');
    const b = path.join(root, 'b.png');
    const c = path.join(root, 'c.png');
    fs.writeFileSync(a, Buffer.from('pixels-a'));
    fs.writeFileSync(b, Buffer.from('pixels-b'));
    fs.writeFileSync(c, Buffer.from('pixels-c'));
    const events: Fixture[] = [
      { type: 'user-message', sessionId, uuid: 'u-img', data: { text: 'look', attachments: [a] } },
      { type: 'tool-result', sessionId, uuid: 't2', data: { toolUseId: 'call_1', toolName: 'Read', toolResult: 'here', images: [b, c] } },
    ];
    writeTranscript(events);
    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'file', mediaType: 'image/png', data: fs.readFileSync(a) }] },
      { role: 'tool', content: [{
        type: 'tool-result', toolCallId: 'call_1', toolName: 'Read',
        output: { type: 'content', value: [
          { type: 'text', text: 'here' },
          { type: 'file', mediaType: 'image/png', data: { type: 'data', data: fs.readFileSync(b) } },
          { type: 'file', mediaType: 'image/png', data: { type: 'data', data: fs.readFileSync(c) } },
        ] },
      }] },
    ];
    const revision = await store.invalidate(sessionId, 'history-mutation');   // memoises currentRevision's one sync read
    watch.calls = [];
    watch.on = true;
    try {
      await expect(store.publish(proposal({ references: events.map(refFor), messages: messages as any, revision }))).resolves.toEqual({ ok: true });
      const restored = await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest });
      expect(restored).toEqual({ ok: true, messages, messageOrigins: [null, ['t2']], eventUuids: ['u-img', 't2'], revision });
      watch.on = false;
      expect(watch.calls).toEqual([]);
    } finally {
      watch.on = false;
    }
  });

  it('restore waits for a publish already queued for the session, so it never reads half of one (B8)', async () => {
    // WHY: restore() became async. Off the per-session chain, a publish could
    // land between its fence read and its manifest read. On the chain, a
    // restore issued while a publish is in flight sees the finished publish.
    const revision = await store.invalidate(sessionId, 'history-mutation');
    const publishing = store.publish(proposal({ revision }));
    const restoring = store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest });
    await expect(publishing).resolves.toEqual({ ok: true });
    await expect(restoring).resolves.toMatchObject({ ok: true, revision });
  });

  it('recomputes pruned and image-collapsed tool results from the untouched event text', async () => {
    const image = path.join(root, 'shot.png');
    fs.writeFileSync(image, Buffer.from('pixels-v1'));
    const long = 'LONG_TOOL_OUTPUT'.repeat(40);
    const events: Fixture[] = [
      { type: 'tool-result', sessionId, uuid: 't1', data: { toolUseId: 'call_1', toolName: 'Bash', toolResult: long } },
      { type: 'tool-result', sessionId, uuid: 't2', data: { toolUseId: 'call_2', toolName: 'Read', toolResult: 'see this', images: [image] } },
    ];
    writeTranscript(events);
    const messages = [{ role: 'tool', content: [
      { type: 'tool-result', toolCallId: 'call_1', toolName: 'Bash', output: { type: 'text', value: prunedToolResultText(long, 100) } },
      { type: 'tool-result', toolCallId: 'call_2', toolName: 'Read', output: { type: 'text', value: imageCollapsedToolResultText('see this', 'Read') } },
    ] }];
    const restored = await roundTrip({ references: events.map(refFor), messages: messages as any, transformation: { kind: 'pruned' } });
    expect(sidecar()).toContain('"keepChars":100');
    expect(sidecar()).toContain('"imageCollapsed":true');
    expect(sidecar()).not.toContain('LONG_TOOL_OUTPUT');
    expect(sidecar()).not.toContain('see this');
    expect(restored).toEqual({ ok: true, messages, messageOrigins: [null], eventUuids: ['t1', 't2'], revision: store.currentRevision(sessionId), transformation: { kind: 'pruned' } });

    // A keep-length the event text cannot support is a corrupt manifest, not a shorter result.
    const manifest = JSON.parse(sidecar());
    manifest.messages[0].content.parts[0].pruned.keepChars = long.length + 1;
    fs.writeFileSync(store.manifestPath(sessionId), JSON.stringify(manifest));
    expect(await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest })).toEqual({ ok: false, reason: 'malformed' });
  });

  it('restore refuses an image the session limits now call oversized — the host falls back to the gated rebuild', async () => {
    const image = path.join(root, 'huge.png');
    fs.writeFileSync(image, pngHeader(2904, 17528));
    const events: Fixture[] = [{ type: 'tool-result', sessionId, uuid: 't2', data: { toolUseId: 'call_1', toolName: 'Read', toolResult: 'here it is', images: [image] } }];
    writeTranscript(events);
    const messages = [{ role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call_1', toolName: 'Read', output: { type: 'content', value: [
      { type: 'text', text: 'here it is' },
      { type: 'file', mediaType: 'image/png', data: { type: 'data', data: fs.readFileSync(image) }, filename: 'huge.png' },
    ] } }] }];
    const revision = await store.invalidate(sessionId, 'history-mutation');
    await expect(store.publish(proposal({ references: events.map(refFor), messages: messages as any, revision }))).resolves.toEqual({ ok: true });
    expect((await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest })).ok).toBe(true);
    expect(await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest, imageLimits: IMAGE_LIMITS_OPENAI })).toEqual({ ok: false, reason: 'image-oversized' });
  });

  it('describes and restores a text result whose oversized image collapsed to the note', async () => {
    const events: Fixture[] = [{ type: 'tool-result', sessionId, uuid: 't3', data: { toolUseId: 'call_2', toolName: 'Read', toolResult: 'Read image', images: ['/tmp/contact.png'] } }];
    writeTranscript(events);
    const value = 'Read image\n' + imageNote({ kind: 'oversized', label: 'contact.png', width: 2904, height: 17528 });
    const messages = [{ role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call_2', toolName: 'Read', output: { type: 'text', value } }] }];
    const restored = await roundTrip({ references: events.map(refFor), messages: messages as any });
    // A pruned part is never a replayable portable origin (replayableOrigin), same as keepChars.
    expect(restored).toEqual({ ok: true, messages, messageOrigins: [null], eventUuids: ['t3'], revision: store.currentRevision(sessionId) });
    expect(sidecar()).toContain('"oversized"');
    expect(sidecar()).not.toContain('above this model');   // fields, never the sentence
  });

  it('describes and restores a MIXED result: a fitting sibling kept, one image collapsed', async () => {
    const ok = path.join(root, 'ok.png'); fs.writeFileSync(ok, pngHeader(640, 480));
    const events: Fixture[] = [{ type: 'tool-result', sessionId, uuid: 't5', data: { toolUseId: 'call_5', toolName: 'Read', toolResult: 'Read images', images: ['/tmp/contact.png', ok] } }];
    writeTranscript(events);
    const text = 'Read images\n' + imageNote({ kind: 'oversized', label: 'contact.png', width: 2904, height: 17528 });
    const messages = [{ role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call_5', toolName: 'Read', output: { type: 'content', value: [
      { type: 'text', text },
      { type: 'file', mediaType: 'image/png', data: { type: 'data', data: fs.readFileSync(ok) }, filename: 'ok.png' },
    ] } }] }];
    const restored = await roundTrip({ references: events.map(refFor), messages: messages as any });
    expect(restored).toEqual({ ok: true, messages, messageOrigins: [null], eventUuids: ['t5'], revision: store.currentRevision(sessionId) });
  });

  it('a user message with a trailing attachment note round-trips; modelAttachments is where its bytes are found', async () => {
    const small = path.join(root, 'small.png'); fs.writeFileSync(small, pngHeader(610, 3686));
    const events: Fixture[] = [{ type: 'user-message', sessionId, uuid: 'u9', data: { text: 'look', attachments: ['/tmp/huge.png', '/tmp/gone.png'], modelAttachments: [small, '/tmp/gone.png'] } }];
    writeTranscript(events);
    const messages = [{ role: 'user', content: [
      { type: 'text', text: 'look' },
      { type: 'file', mediaType: 'image/png', data: fs.readFileSync(small) },
      { type: 'text', text: imageNote({ kind: 'unavailable', label: 'gone.png', reason: 'missing' }) },
    ] }];
    const restored = await roundTrip({ references: events.map(refFor), messages: messages as any });
    expect(restored).toEqual({ ok: true, messages, messageOrigins: [null], eventUuids: ['u9'], revision: store.currentRevision(sessionId) });
  });

  it('a user message carrying a "downscaled" note round-trips through the note descriptor', async () => {
    const small = path.join(root, 'small.png'); fs.writeFileSync(small, pngHeader(1221, 7372));
    const events: Fixture[] = [{ type: 'user-message', sessionId, uuid: 'u10', data: { text: 'look', attachments: ['/tmp/contact.png'], modelAttachments: [small], originalSizes: [{ width: 2904, height: 17528 }] } }];
    writeTranscript(events);
    const messages = [{ role: 'user', content: [
      { type: 'text', text: 'look' },
      { type: 'file', mediaType: 'image/png', data: fs.readFileSync(small) },
      { type: 'text', text: imageNote({ kind: 'downscaled', label: 'contact.png', width: 2904, height: 17528, shownWidth: 1221, shownHeight: 7372 }) },
    ] }];
    const restored = await roundTrip({ references: events.map(refFor), messages: messages as any });
    expect(restored).toEqual({ ok: true, messages, messageOrigins: [null], eventUuids: ['u10'], revision: store.currentRevision(sessionId) });
    expect(sidecar()).toContain('"downscaled"');
    expect(sidecar()).not.toContain('small text may be unreadable');   // fields only, never the sentence
  });

  it('a note that does not recompute exactly is not describable (no silent drift)', async () => {
    const events: Fixture[] = [{ type: 'tool-result', sessionId, uuid: 't4', data: { toolUseId: 'call_3', toolName: 'Read', toolResult: 'Read image', images: ['/tmp/a.png'] } }];
    writeTranscript(events);
    const value = "Read image\n[image not attached: a.png is 2904×17528 px, above this model's image size limit] trailing";
    const messages = [{ role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call_3', toolName: 'Read', output: { type: 'text', value } }] }];
    const revision = await store.invalidate(sessionId, 'history-mutation');
    await expect(store.publish(proposal({ references: events.map(refFor), messages: messages as any, revision }))).resolves.toEqual({ ok: false, reason: 'unreferenced-history' });
  });

  it('keeps injected user strings as bounded literals and refuses an oversized one', async () => {
    const steer = '<steer>\nhurry up\n</steer>';
    const restored = await roundTrip({ messages: [...proposal().messages, { role: 'user', content: steer }] as any });
    expect(restored).toEqual({ ok: true, messages: [...proposal().messages, { role: 'user', content: steer }], messageOrigins: [['u1'], null, null], eventUuids: ['u1', 'r1', 'a1'], revision: store.currentRevision(sessionId) });

    const oversized = 'x'.repeat(64 * 1024 + 1);
    await expect(roundTrip({ messages: [{ role: 'user', content: oversized }] as any }))
      .resolves.toEqual({ ok: false, reason: 'unreferenced-history' });
  });

  it('preserves literal rule origin across exact restores and republishes without inferring origin from human text', async () => {
    const rule = '<project-rule source=".claude/rules/api.md">\nAlways validate input.\n</project-rule>';
    const appRule = markAppGenerated({ role: 'user', content: rule } as const);
    const humanRule = { role: 'user', content: rule } as const;
    const restored = await roundTrip({ messages: [...proposal().messages, appRule, humanRule] as any });
    expect(restored.ok).toBe(true);
    expect(JSON.parse(sidecar()).messages.slice(-2)).toEqual([
      { role: 'user', content: { kind: 'literal', value: rule }, appGenerated: true },
      { role: 'user', content: { kind: 'literal', value: rule } },
    ]);
    expect(isAppGenerated(restored.messages.at(-2))).toBe(true);
    expect(isAppGenerated(restored.messages.at(-1))).toBe(false);
    expect(summaryProvenanceNote(restored.messages.slice(-2)).match(/the message beginning/g)).toHaveLength(1);
    // The private marker belongs in the sidecar, not the provider-visible message.
    expect(JSON.stringify(restored.messages.slice(-2))).toBe(JSON.stringify([appRule, humanRule]));
    const again = await roundTrip({ messages: restored.messages });
    expect(again.ok).toBe(true);
    expect(isAppGenerated(again.messages.at(-2))).toBe(true);
    expect(isAppGenerated(again.messages.at(-1))).toBe(false);
  });

  it('does not spend a real human anchor on an earlier identical app rule', async () => {
    const rule = '<project-rule source="x">same words</project-rule>';
    const human: Fixture = { type: 'user-message', sessionId, uuid: 'human-rule', data: { text: rule } };
    writeTranscript([human]);
    const messages = [markAppGenerated({ role: 'user', content: rule } as const), { role: 'user', content: rule }];
    const restored = await roundTrip({ references: [refFor(human)], messages: messages as any });
    expect(restored.ok).toBe(true);
    expect(JSON.parse(sidecar()).messages).toEqual([
      { role: 'user', content: { kind: 'literal', value: rule }, appGenerated: true },
      { role: 'user', content: { kind: 'event', uuid: 'human-rule', field: 'user-text' } },
    ]);
    expect(isAppGenerated(restored.messages[0])).toBe(true);
    expect(isAppGenerated(restored.messages[1])).toBe(false);
    expect(summaryProvenanceNote(restored.messages).match(/the message beginning/g)).toHaveLength(1);
    expect(restored.eventUuids).toEqual(['human-rule']);
    const again = await roundTrip({ references: [refFor(human)], messages: restored.messages });
    expect(again.ok).toBe(true);
    expect(JSON.parse(sidecar()).messages[1].content).toEqual({ kind: 'event', uuid: 'human-rule', field: 'user-text' });
    expect(isAppGenerated(again.messages[0])).toBe(true);
    expect(isAppGenerated(again.messages[1])).toBe(false);
  });

  it('keeps transcript-backed app messages as references rather than literals', async () => {
    const events: Fixture[] = [
      { type: 'skill-invoked', sessionId, uuid: 'skill', data: { body: 'skill instructions' } },
      { type: 'compact-summary', sessionId, uuid: 'summary', data: { summary: 'previous work' } },
      { type: 'user-message', sessionId, uuid: 'injected', data: { text: 'helper report', injected: 'specialist-report' } },
    ];
    writeTranscript(events);
    const messages = [
      markAppGenerated({ role: 'user', content: 'skill instructions' } as const),
      markAppGenerated({ role: 'user', content: '[Earlier conversation summary]\nprevious work' } as const),
      markAppGenerated({ role: 'user', content: 'helper report' } as const),
    ];
    const restored = await roundTrip({ references: events.map(refFor), messages: messages as any });
    expect(restored.ok).toBe(true);
    expect(JSON.parse(sidecar()).messages.map((m: any) => m.content)).toEqual([
      { kind: 'event', uuid: 'skill', field: 'skill-text' },
      { kind: 'event', uuid: 'summary', field: 'summary-text' },
      { kind: 'event', uuid: 'injected', field: 'user-text' },
    ]);
    expect(sidecar()).not.toContain('skill instructions');
    expect(sidecar()).not.toContain('previous work');
    expect(sidecar()).not.toContain('helper report');
    expect(restored.messages.every(isAppGenerated)).toBe(true);
  });

  it('fences late publication, binding mismatch, transcript advance, malformed and oversized state', async () => {
    const first = await store.invalidate(sessionId, 'history-mutation');
    await store.publish({ ...proposal(), revision: first });
    await store.invalidate(sessionId, 'context-clear');
    await expect(store.publish({ ...proposal(), revision: first })).resolves.toEqual({ ok: false, reason: 'stale-generation' });
    expect(await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest })).toEqual({ ok: false, reason: 'ineligible' });

    const next = await store.invalidate(sessionId, 'history-mutation');
    await store.publish({ ...proposal(), revision: next });
    expect(await store.restore({ sessionId, transcriptPath: transcript, binding: `${binding}-other`, assemblyDigest })).toEqual({ ok: false, reason: 'binding-mismatch' });
    expect(await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest: 'assembly-v2' })).toEqual({ ok: false, reason: 'assembly-mismatch' });
    fs.appendFileSync(transcript, `${JSON.stringify({ type: 'user-message', sessionId, uuid: 'u2', data: { text: 'later' } })}\n`);
    expect(await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest })).toEqual({ ok: false, reason: 'transcript-advanced' });

    fs.writeFileSync(store.manifestPath(sessionId), '{bad');
    expect(await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest })).toEqual({ ok: false, reason: 'malformed' });
    fs.writeFileSync(store.manifestPath(sessionId), Buffer.alloc(16 * 1024 * 1024 + 1));
    expect(await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest })).toEqual({ ok: false, reason: 'oversized' });
  });

  it('invalidates an older checkpoint before oversized/failed replacement and survives failed unlink', async () => {
    const first = await store.invalidate(sessionId, 'history-mutation');
    await store.publish({ ...proposal(), revision: first });
    const second = await store.invalidate(sessionId, 'history-mutation');
    // WHY: the sidecar only ever copies bounded injected literals, so the 16 MiB
    // bound is reached by their COUNT — a single giant message would be rejected
    // as unreferenced-history long before size ever mattered.
    const flood = Array.from({ length: 300 }, () => ({ role: 'user', content: 'x'.repeat(60_000) }));
    await expect(store.publish(proposal({ revision: second, messages: flood as any })))
      .resolves.toEqual({ ok: false, reason: 'oversized' });
    expect(await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest })).toEqual({ ok: false, reason: 'ineligible' });

    let writes = 0;
    const failing = new AcceptedHistoryStore(path.join(root, 'electron-user-data'), { beforeRename: () => { if (++writes > 1) throw new Error('disk'); } });
    const third = await failing.invalidate(sessionId, 'history-mutation');
    await expect(failing.publish({ ...proposal(), revision: third })).resolves.toEqual({ ok: false, reason: 'write-failed' });
    expect(await failing.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest })).toEqual({ ok: false, reason: 'ineligible' });

    const unlinkFailing = new AcceptedHistoryStore(path.join(root, 'electron-user-data'), { unlink: () => { throw new Error('busy'); } });
    await expect(unlinkFailing.remove(sessionId)).resolves.toEqual({ ok: false, reason: 'unlink-failed' });
    expect(await unlinkFailing.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest })).toEqual({ ok: false, reason: 'ineligible' });
  });

  it('removes its temp file when a publish fails before the rename', async () => {
    // WHY: a failed write/rename used to leave a full-size .tmp copy behind every turn.
    let writes = 0;
    const failing = new AcceptedHistoryStore(path.join(root, 'electron-user-data'), { beforeRename: () => { if (++writes > 1) throw new Error('locked'); } });
    const rev = await failing.invalidate(sessionId, 'history-mutation');
    await expect(failing.publish({ ...proposal(), revision: rev })).resolves.toEqual({ ok: false, reason: 'write-failed' });
    const leftovers = fs.readdirSync(path.dirname(failing.manifestPath(sessionId))).filter(n => n.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });

  it('validates user attachment bytes and removes orphan sidecars when the real transcript disappears', async () => {
    const image = path.join(root, 'image.png');
    fs.writeFileSync(image, Buffer.from('pixels-v1'));
    const events: Fixture[] = [{ type: 'user-message', sessionId, uuid: 'u-img', data: { text: 'look', attachments: [image] } }];
    writeTranscript(events);
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'file', mediaType: 'image/png', data: fs.readFileSync(image) }] }];
    const restored = await roundTrip({ references: events.map(refFor), messages: messages as any });
    expect(restored).toEqual({ ok: true, messages, messageOrigins: [null], eventUuids: ['u-img'], revision: store.currentRevision(sessionId) });

    fs.writeFileSync(image, Buffer.from('pixels-v2'));
    expect(await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest })).toEqual({ ok: false, reason: 'image-mismatch' });

    fs.rmSync(transcript);
    await store.cleanupOrphans();
    expect(fs.existsSync(store.manifestPath(sessionId))).toBe(false);
  });

  // 2026-09-16 smoothness sweep, C1: publish() runs at every turn boundary and
  // used to re-read and re-parse the whole transcript synchronously. The reader
  // now keeps the parsed prefix and reads only what was appended, off the main
  // thread — and must answer exactly what the whole-file reader answered.
  describe('incremental transcript reader', () => {
    const extra: Fixture[] = [
      { type: 'user-message', sessionId, uuid: 'u2', data: { text: 'more' } },
      { type: 'assistant-text', sessionId, uuid: 'a2', data: { partId: 'text-1', text: 'reply' } },
    ];
    function appendTranscript(events: Fixture[]): void {
      fs.appendFileSync(transcript, events.map(e => JSON.stringify(e)).join('\n') + '\n');
    }
    async function publishFresh(input: Partial<AcceptedHistoryProposal> = {}) {
      const revision = await store.invalidate(sessionId, 'history-mutation');
      return store.publish(proposal({ ...input, revision }));
    }

    it('keeps only an independently allocated suffix of a cold transcript', async () => {
      fs.appendFileSync(transcript, JSON.stringify({ type: 'user-message', uuid: 'large', data: { text: 'x'.repeat(128 * 1024) } }) + '\n');
      await store.reader.read(transcript);
      const hit = (store.reader as any).cache.get(transcript);
      expect(hit.check.length).toBe(4096);
      // Compare to an independent copy: Node's pool size and allocator padding
      // vary by runtime, so a fixed 8 KB ceiling would test Node, not retention.
      const smallCopy = Buffer.from(Buffer.alloc(4096));
      expect(hit.check.buffer.byteLength).toBeLessThanOrEqual(smallCopy.buffer.byteLength);
      expect(hit.check.buffer.byteLength).toBeLessThan(fs.statSync(transcript).size);
    });

    it('bounds cached source bytes and bypasses huge transcripts without losing events', async () => {
      const cache = (store.reader as any).cache as Map<string, { bytes: number }>;
      const large = { type: 'user-message', uuid: 'large', data: { text: 'x'.repeat(12 * 1024 * 1024) } };
      for (let i = 0; i < 6; i++) {
        const file = path.join(root, `cached-${i}.jsonl`);
        fs.writeFileSync(file, JSON.stringify(large) + '\n');
        expect((await store.reader.read(file))?.events.has('large')).toBe(true);
      }
      expect([...cache.values()].reduce((sum, entry) => sum + entry.bytes, 0)).toBeLessThanOrEqual(64 * 1024 * 1024);
      fs.appendFileSync(transcript, JSON.stringify({ ...large, data: { text: 'x'.repeat(17 * 1024 * 1024) } }) + '\n');
      expect((await store.reader.read(transcript))?.events.has('large')).toBe(true);
      expect(cache.has(transcript)).toBe(false);
    });

    it('releases runtime cache after queued publication without deleting its continuation', async () => {
      let entered!: () => void;
      let unblock!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { unblock = resolve; });
      store = new AcceptedHistoryStore(path.join(root, 'electron-user-data'), { beforeRename: async () => { entered(); await gate; } });
      const publication = store.publish(proposal());
      await started;
      let releasing: Promise<void>;
      try { releasing = (store as any).releaseSession(sessionId); }
      finally { unblock(); }
      await expect(publication).resolves.toEqual({ ok: true });
      await releasing;
      expect((store.reader as any).cache.has(transcript)).toBe(false);
      expect((store as any).transcriptBySession.has(sessionId)).toBe(false);
      expect((await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest })).ok).toBe(true);
    });

    it('a second publish after an append reads incrementally and restore still sees the whole-file digest', async () => {
      await expect(publishFresh()).resolves.toEqual({ ok: true });
      expect(store.reader.stats).toEqual({ full: 1, incremental: 0 });
      appendTranscript(extra);
      await expect(publishFresh({ references: [...base.slice(0, 3), ...extra].map(refFor), messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: [
          { type: 'reasoning', text: 'summary' },
          { type: 'text', text: 'answer' },
        ] },
        { role: 'user', content: 'more' },
        { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
      ] as any })).resolves.toEqual({ ok: true });
      expect(store.reader.stats).toEqual({ full: 1, incremental: 1 });
      // restore() reads the whole file and compares its digest to the manifest's.
      const restored = await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest });
      expect(restored.ok).toBe(true);
      expect((restored as any).eventUuids).toEqual(['u1', 'r1', 'a1', 'u2', 'a2']);
    });

    it('a transcript whose earlier bytes changed (header rewritten) is re-read in full', async () => {
      await expect(publishFresh()).resolves.toEqual({ ok: true });
      // Rewrite with a LONGER header line and the same events: size grows, prefix differs.
      fs.writeFileSync(transcript, [JSON.stringify({ v: 1, sessionId, title: 'renamed later' }), ...base.map(e => JSON.stringify(e)), ''].join('\n'));
      await expect(publishFresh()).resolves.toEqual({ ok: true });
      expect(store.reader.stats).toEqual({ full: 2, incremental: 0 });
      expect((await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest })).ok).toBe(true);
    });

    it('a transcript that shrank is re-read in full', async () => {
      appendTranscript(extra);
      await expect(publishFresh()).resolves.toEqual({ ok: true });
      writeTranscript(base); // back to the shorter file
      await expect(publishFresh()).resolves.toEqual({ ok: true });
      expect(store.reader.stats).toEqual({ full: 2, incremental: 0 });
      expect((await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest })).ok).toBe(true);
    });

    it('a duplicate uuid appended later still fails the publish', async () => {
      await expect(publishFresh()).resolves.toEqual({ ok: true });
      appendTranscript([{ type: 'user-message', sessionId, uuid: 'u1', data: { text: 'again' } }]);
      await expect(publishFresh()).resolves.toEqual({ ok: false, reason: 'unreferenced-history' });
    });

    it('a torn tail is hashed into the digest but never cached; completing the line reads on', async () => {
      await expect(publishFresh()).resolves.toEqual({ ok: true });
      fs.appendFileSync(transcript, '{"type":"user-message","sessionId":"' + sessionId + '","uuid":"u2","data":{"te');
      await expect(publishFresh()).resolves.toEqual({ ok: true });
      // The manifest's digest must be of the WHOLE file, torn tail included.
      expect((await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest })).ok).toBe(true);
      fs.appendFileSync(transcript, 'xt":"more"}}\n');
      await expect(publishFresh()).resolves.toEqual({ ok: true });
      expect(store.reader.stats.full).toBe(1);
      const restored = await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest });
      expect(restored.ok).toBe(true);
    });

    it('a junk line in the middle is skipped, and events after it stay referenceable — incrementally too', async () => {
      // WHY (review, 2026-09-16): a crash-sealed torn record is exactly this
      // shape. An earlier draft stopped parsing at it, which made every later
      // publish for that session "unreferenced-history" for good.
      await expect(publishFresh()).resolves.toEqual({ ok: true });
      fs.appendFileSync(transcript, '{"type":"user-message","sessionId":"x","uuid":"torn","data":{"te\n');
      appendTranscript(extra);
      await expect(publishFresh({ references: [...base.slice(0, 3), ...extra].map(refFor), messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: [{ type: 'reasoning', text: 'summary' }, { type: 'text', text: 'answer' }] },
        { role: 'user', content: 'more' },
        { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
      ] as any })).resolves.toEqual({ ok: true });
      expect(store.reader.stats).toEqual({ full: 1, incremental: 1 });
      const restored = await store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest });
      expect(restored.ok).toBe(true);
      expect((restored as any).eventUuids).toEqual(['u1', 'r1', 'a1', 'u2', 'a2']);
      // The cached prefix survives the junk line: a third publish is incremental again.
      await expect(publishFresh({ references: [...base.slice(0, 3), ...extra].map(refFor), messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: [{ type: 'reasoning', text: 'summary' }, { type: 'text', text: 'answer' }] },
        { role: 'user', content: 'more' },
        { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
      ] as any })).resolves.toEqual({ ok: true });
      expect(store.reader.stats).toEqual({ full: 1, incremental: 2 });
    });

    it('remove() forgets the session\'s cached prefix', async () => {
      await expect(publishFresh()).resolves.toEqual({ ok: true });
      await store.remove(sessionId);
      const revision = await store.invalidate(sessionId, 'history-mutation');
      await expect(store.publish(proposal({ revision }))).resolves.toEqual({ ok: true });
      expect(store.reader.stats.full).toBe(2);
    });
  });
});
