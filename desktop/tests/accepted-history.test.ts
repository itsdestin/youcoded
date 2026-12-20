// The private "accepted history" checkpoint: what the model was actually told is saved beside the
// transcript as REFERENCES to it (never a second copy of the conversation), and restored exactly on
// Resume. Anything that cannot be reproduced exactly must refuse, so the chat is rebuilt the safe way.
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

// Pass-through fs whose sync reads are RECORDED while `watch.on` is set: how the blocking-read test proves
// publish()/restore() never read synchronously (vi.spyOn cannot patch the namespace the store imports).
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
const UNREF = { ok: false, reason: 'unreferenced-history' };
type Fixture = { type: string; sessionId: string; uuid: string; data: Record<string, any> };
const COALESCED = new Set(['assistant-text', 'assistant-thinking']);

/** Mirrors SessionStore.append's bookkeeping: a coalesced delta anchors a slice of its part text, anything else its whole data blob. */
function refFor(e: Fixture): PersistedEventReference {
  return COALESCED.has(e.type) && e.data?.partId
    ? { eventUuid: e.uuid, anchorUuid: e.uuid, type: e.type as any, partId: String(e.data.partId), start: 0, end: String(e.data.text ?? '').length }
    : { eventUuid: e.uuid, anchorUuid: e.uuid, type: e.type as any, start: 0, end: JSON.stringify(e.data ?? {}).length };
}
const ev = (type: string, uuid: string, data: Record<string, any>): Fixture => ({ type, sessionId, uuid, data });
const textEv = (uuid: string, text: string, n = 0) => ev('assistant-text', uuid, { partId: `text-${n}`, text });
const toolMsg = (parts: any[]) => ({ role: 'tool', content: parts });
const imgFile = (data: Buffer, filename?: string) => ({ type: 'file', mediaType: 'image/png', data: { type: 'data', data }, ...(filename ? { filename } : {}) });

describe('accepted history checkpoint', () => {
  let root: string;
  let transcript: string;
  let store: AcceptedHistoryStore;

  const base: Fixture[] = [
    ev('user-message', 'u1', { text: 'hello' }),
    ev('assistant-thinking', 'r1', { partId: 'reasoning-0', text: 'summary' }),
    textEv('a1', 'answer'),
    ev('turn-complete', 'done', {}),
  ];
  const baseMessages = (): any[] => [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: [
      { type: 'reasoning', text: 'summary', providerOptions: { openai: { itemId: 'rs_1', reasoningEncryptedContent: 'PRIVATE_SENTINEL' } } },
      { type: 'text', text: 'answer', providerOptions: { openai: { itemId: 'msg_1', phase: 'final_answer' } } },
    ] },
  ];
  const extra = [ev('user-message', 'u2', { text: 'more' }), textEv('a2', 'reply', 1)];
  const extraMessages = (): any[] => [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: [{ type: 'reasoning', text: 'summary' }, { type: 'text', text: 'answer' }] },
    { role: 'user', content: 'more' },
    { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
  ];

  const writeTranscript = (events: Fixture[]) =>
    fs.writeFileSync(transcript, [JSON.stringify({ v: 1, sessionId }), ...events.map(e => JSON.stringify(e)), ''].join('\n'));
  const append = (events: Fixture[]) => fs.appendFileSync(transcript, events.map(e => JSON.stringify(e)).join('\n') + '\n');
  const sidecar = () => fs.readFileSync(store.manifestPath(sessionId), 'utf8');
  const manifestOf = () => JSON.parse(sidecar());
  const restore = (extraInput: object = {}): Promise<any> => store.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest, ...extraInput });
  const restoredOk = (messages: any[], origins: any[], uuids: string[], more: object = {}) =>
    ({ ok: true, messages, messageOrigins: origins, eventUuids: uuids, revision: store.currentRevision(sessionId), ...more });

  function proposal(overrides: Partial<AcceptedHistoryProposal> = {}): AcceptedHistoryProposal {
    return { sessionId, transcriptPath: transcript, binding, assemblyDigest, revision: store.currentRevision(sessionId),
      references: base.slice(0, 3).map(refFor), messages: baseMessages() as any, ...overrides };
  }
  /** Publish at a fresh revision (as the host does after every history change). */
  async function publish(input: Partial<AcceptedHistoryProposal> = {}) {
    const revision = await store.invalidate(sessionId, 'history-mutation');
    return store.publish(proposal({ ...input, revision }));
  }
  /** Publish `input`, then return what a later restore sees (or the refusal). */
  async function roundTrip(input: Partial<AcceptedHistoryProposal>): Promise<any> {
    const published = await publish(input);
    return published.ok ? restore() : published;
  }
  /** WHERE in the manifest a marker string lives, not just that it appears. */
  function markerPaths(value: unknown, marker: string, trail: string[] = []): string[][] {
    if (typeof value === 'string') return value.includes(marker) ? [trail] : [];
    if (Array.isArray(value)) return value.flatMap((x, i) => markerPaths(x, marker, [...trail, String(i)]));
    if (value && typeof value === 'object') return Object.entries(value).flatMap(([k, x]) => markerPaths(x, marker, [...trail, k]));
    return [];
  }
  const tmpFile = (name: string, data: Buffer) => { const f = path.join(root, name); fs.writeFileSync(f, data); return f; };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-accepted-history-'));
    transcript = path.join(root, 'native', 'session.jsonl');
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    writeTranscript(base);
    store = new AcceptedHistoryStore(path.join(root, 'electron-user-data'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

  it('saves references, not a copy of the chat, keeps the private reasoning owner-only, and restores it exactly', async () => {
    await expect(publish()).resolves.toEqual({ ok: true });
    expect(sidecar()).toContain('PRIVATE_SENTINEL');   // the one thing the transcript cannot re-derive
    expect(sidecar()).not.toContain('"text":"hello"');
    expect(sidecar()).not.toContain('"text":"answer"');
    // WHY the guard: Windows reports 0o666 for every file; owner-only there would be an ACL the store does not set.
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.dirname(store.manifestPath(sessionId))).mode & 0o077).toBe(0);
      expect(fs.statSync(store.manifestPath(sessionId)).mode & 0o077).toBe(0);
    }
    expect(await restore()).toEqual(restoredOk(baseMessages(), [['u1'], null], ['u1', 'r1', 'a1']));
  });

  it('refuses to restore when anything it depends on has moved: late publishes, other model, longer transcript, damaged or huge file', async () => {
    const first = await store.invalidate(sessionId, 'history-mutation');
    await store.publish(proposal({ revision: first }));
    await store.invalidate(sessionId, 'context-clear');
    await expect(store.publish(proposal({ revision: first }))).resolves.toEqual({ ok: false, reason: 'stale-generation' });
    expect(await restore()).toEqual({ ok: false, reason: 'ineligible' });

    await publish();
    expect(await restore({ binding: `${binding}-other` })).toEqual({ ok: false, reason: 'binding-mismatch' });
    expect(await restore({ assemblyDigest: 'assembly-v2' })).toEqual({ ok: false, reason: 'assembly-mismatch' });
    append([ev('user-message', 'u3', { text: 'later' })]);
    expect(await restore()).toEqual({ ok: false, reason: 'transcript-advanced' });
    fs.writeFileSync(store.manifestPath(sessionId), '{bad');
    expect(await restore()).toEqual({ ok: false, reason: 'malformed' });
    fs.writeFileSync(store.manifestPath(sessionId), Buffer.alloc(16 * 1024 * 1024 + 1));
    expect(await restore()).toEqual({ ok: false, reason: 'oversized' });
  });

  it('a tampered manifest is refused: bad role, wrong provenance flag, bad transformation, or a non-text field', async () => {
    await publish();
    const original = sidecar();
    const tamper = (mutate: (m: any) => void) => {
      const m = JSON.parse(original); mutate(m);
      fs.writeFileSync(store.manifestPath(sessionId), JSON.stringify(m));
      return restore();
    };
    for (const mutate of [
      (m: any) => { m.messages[0].role = 'root'; },
      (m: any) => { m.messages[0].appGenerated = true; },
      (m: any) => { m.transformation = { kind: 'summary' }; },
      (m: any) => { m.transformation = { kind: 'rewritten' }; },
      (m: any) => { m.messages[0].content = { kind: 'event', uuid: 'u1', field: 'tool-call' }; },
    ]) expect(await tamper(mutate)).toEqual({ ok: false, reason: 'malformed' });
  });

  describe('the transcript on disk', () => {
    // 2026-09-27: a transcript that exists but could not be read (a Windows lock) used to delete the checkpoint.
    it('an unreadable transcript fails the restore but keeps the checkpoint; a deleted one retires it', async () => {
      await publish();
      const removal = vi.spyOn(store, 'remove');
      const realReadFile = fs.promises.readFile;
      const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation((async (file: any, ...rest: any[]) => {
        if (String(file) === transcript) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        return (realReadFile as any)(file, ...rest);
      }) as any);
      try { expect(await restore()).toEqual({ ok: false, reason: 'transcript-unreadable' }); } finally { spy.mockRestore(); }
      expect(removal).not.toHaveBeenCalled();
      expect(fs.existsSync(store.manifestPath(sessionId))).toBe(true);
      expect((await restore()).ok).toBe(true);

      fs.rmSync(transcript);
      expect(await restore()).toEqual({ ok: false, reason: 'missing-transcript' });
      await vi.waitFor(() => expect(fs.existsSync(store.manifestPath(sessionId))).toBe(false));
    });

    it('a restore issued while a publish is in flight waits for it, so it never reads half a checkpoint', async () => {
      const revision = await store.invalidate(sessionId, 'history-mutation');
      const publishing = store.publish(proposal({ revision }));
      const restoring = restore();
      await expect(publishing).resolves.toEqual({ ok: true });
      await expect(restoring).resolves.toMatchObject({ ok: true, revision });
    });

    it('publish and restore with images make no blocking file read', async () => {
      // WHY: both run at every turn boundary / Resume; sync reads here froze every window.
      const [a, b, c] = ['a', 'b', 'c'].map(n => tmpFile(`${n}.png`, Buffer.from(`pixels-${n}`)));
      const events = [ev('user-message', 'u-img', { text: 'look', attachments: [a] }),
        ev('tool-result', 't2', { toolUseId: 'call_1', toolName: 'Read', toolResult: 'here', images: [b, c] })];
      writeTranscript(events);
      const messages = [{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'file', mediaType: 'image/png', data: fs.readFileSync(a) }] },
        toolMsg([{ type: 'tool-result', toolCallId: 'call_1', toolName: 'Read', output: { type: 'content', value: [{ type: 'text', text: 'here' }, imgFile(fs.readFileSync(b)), imgFile(fs.readFileSync(c))] } }])];
      const revision = await store.invalidate(sessionId, 'history-mutation');   // memoises the one allowed sync read
      watch.calls = []; watch.on = true;
      try {
        await expect(store.publish(proposal({ references: events.map(refFor), messages: messages as any, revision }))).resolves.toEqual({ ok: true });
        expect(await restore()).toEqual(restoredOk(messages, [null, ['t2']], ['u-img', 't2']));
      } finally { watch.on = false; }
      expect(watch.calls).toEqual([]);
    });
  });

  describe('rebuilding what the model saw from transcript text', () => {
    it('a summary and a skill body come back flagged as app-made, with the summary anchor kept and no text copied', async () => {
      const events = [ev('compact-summary', 'c1', { summary: 'SUMMARY_BODY' }), ev('skill-invoked', 's1', { body: 'SKILL_BODY', args: 'SKILL_ARGS' })];
      writeTranscript(events);
      const messages = [{ role: 'user', content: '[Earlier conversation summary]\nSUMMARY_BODY' }, { role: 'user', content: 'SKILL_BODY\n\nSKILL_ARGS' }];
      const restored = await roundTrip({ references: events.map(refFor), messages: messages as any, transformation: { kind: 'summary', summaryEventUuid: 'c1' } });
      expect(restored.messages.map(isAppGenerated)).toEqual([true, true]);
      expect(summaryProvenanceNote(restored.messages)).toContain('"SKILL_BODY SKILL_ARGS"');
      expect(sidecar()).not.toContain('SUMMARY_BODY');
      expect(sidecar()).not.toContain('SKILL_BODY');
      expect(restored).toEqual(restoredOk(messages, [['c1'], ['s1']], ['c1', 's1'], { transformation: { kind: 'summary', summaryEventUuid: 'c1' } }));
    });

    it('a retained repeat of a retired message cites the kept one; a legacy marker beside an older identical one refuses', async () => {
      const old = ev('user-message', 'before', { text: 'repeat' });
      const kept = ev('user-message', 'after', { text: 'repeat' });
      const marker = ev('compact-summary', 'sum', { summary: 'memory', compactionRecord: { v: 1, generation: 1, sourceRevision: 2, resumeFrom: refFor(kept), coveredThrough: refFor(old) } });
      writeTranscript([old, kept, marker]);
      const restored = await roundTrip({ references: [old, kept, marker].map(refFor),
        messages: [{ role: 'user', content: '[Earlier conversation summary]\nmemory' }, { role: 'user', content: 'repeat' }] as any,
        transformation: { kind: 'summary', summaryEventUuid: 'sum' } });
      expect(restored.messageOrigins).toEqual([['sum'], ['after']]);

      const earlier = ev('compact-summary', 'old-summary', { summary: 'same' });
      const current = ev('compact-summary', 'new-summary', { summary: 'same' });
      writeTranscript([earlier, current]);
      expect(await roundTrip({ references: [earlier, current].map(refFor), messages: [{ role: 'user', content: '[Earlier conversation summary]\nsame' }] as any,
        transformation: { kind: 'summary', summaryEventUuid: 'new-summary' } })).toEqual(UNREF);
      // a marker the transcript does not hold
      expect(await roundTrip({ references: [earlier, current].map(refFor), messages: [] as any, transformation: { kind: 'summary', summaryEventUuid: 'nope' } })).toEqual(UNREF);
    });

    it('merged assistant text and an interrupted partial string are rebuilt from consecutive anchors', async () => {
      const events = [textEv('a1', 'ans', 0), textEv('a2', 'wer', 1), textEv('a3', 'more', 2), textEv('a4', 'text', 3)];
      writeTranscript(events);
      const messages = [{ role: 'assistant', content: [{ type: 'text', text: 'answer' }] }, { role: 'assistant', content: 'moretext' }];
      const restored = await roundTrip({ references: events.map(refFor), messages: messages as any });
      expect(sidecar()).toContain('"kind":"concat"');
      expect(sidecar()).not.toContain('moretext');
      expect(restored).toEqual(restoredOk(messages, [['a1', 'a2'], ['a3', 'a4']], ['a1', 'a2', 'a3', 'a4']));
    });

    it('references must tile each persisted part: a partial cover, a gap, an overlap and an abandoned retry all refuse', async () => {
      const partial = base.slice(0, 3).map(refFor);
      partial[2] = { ...partial[2], end: 3 };
      expect(await publish({ references: partial })).toEqual({ ok: false, reason: 'unreferenced-history' });

      writeTranscript([textEv('a1', 'hello')]);
      const ref = (start: number, end: number): PersistedEventReference => ({ eventUuid: `d-${start}-${end}`, anchorUuid: 'a1', type: 'assistant-text' as any, partId: 'text-0', start, end });
      const messages = [{ role: 'assistant', content: 'hello' }];
      expect(await roundTrip({ references: [ref(0, 3), ref(3, 5)], messages: messages as any })).toEqual(restoredOk(messages, [['a1']], ['a1']));
      expect(await roundTrip({ references: [ref(0, 2), ref(3, 5)], messages: messages as any })).toEqual(UNREF);
      expect(await roundTrip({ references: [ref(0, 3), ref(2, 5)], messages: messages as any })).toEqual(UNREF);

      // text flushed by an abandoned retry was never accepted, so it may not be cited
      writeTranscript([...base, textEv('abandoned', 'abandoned', 9)]);
      expect(await publish({ messages: [{ role: 'assistant', content: [{ type: 'text', text: 'abandoned' }] }] as any })).toEqual({ ok: false, reason: 'unreferenced-history' });
      expect(await restore()).toEqual({ ok: false, reason: 'ineligible' });
    });

    it('parallel tool calls keep only the wrapper argument string, in one place; per-call input and output stay in the transcript', async () => {
      const events = [ev('tool-use', 't1', { toolUseId: 'call_1', toolName: 'Bash', toolInput: { command: 'SECRET_TOOL_INPUT' } }),
        ev('tool-result', 't2', { toolUseId: 'call_1', toolName: 'Bash', toolResult: 'SECRET_TOOL_OUTPUT' })];
      writeTranscript(events);
      const wrapper = { itemId: 'fc_parallel', toolCallId: 'call_1', toolName: 'Bash', index: 0, count: 1,
        input: '{"calls":[{"name":"Bash","arguments":"{\\"command\\":\\"WRAPPER_ARGUMENT_MARKER\\"}"}]}' };
      const messages = [{ role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'call_1', toolName: 'Bash', input: { command: 'SECRET_TOOL_INPUT' }, providerOptions: { openai: { itemId: 'fc_1', parallelToolCall: wrapper } } }] },
        toolMsg([{ type: 'tool-result', toolCallId: 'call_1', toolName: 'Bash', output: { type: 'text', value: 'SECRET_TOOL_OUTPUT' }, providerOptions: { openai: { parallelToolCall: wrapper } } }])];
      const restored = await roundTrip({ references: events.map(refFor), messages: messages as any });
      expect(sidecar()).not.toContain('SECRET_TOOL_INPUT');
      expect(sidecar()).not.toContain('SECRET_TOOL_OUTPUT');
      const marked = markerPaths(manifestOf(), 'WRAPPER_ARGUMENT_MARKER');
      expect(marked.map(p => p.slice(-3).join('.'))).toEqual(['openai.parallelToolCall.input', 'openai.parallelToolCall.input']);
      expect(restored).toEqual(restoredOk(messages, [null, null], ['t1', 't2']));
    });

    it('an encrypted reasoning item with no summary text round-trips with no reference; no other empty part is allowed', async () => {
      // WHY: @ai-sdk/openai emits an empty reasoning part; without this every such turn was unpublishable forever.
      const events = [ev('user-message', 'u1', { text: 'hello' }), textEv('a1', 'answer')];
      writeTranscript(events);
      const messages = baseMessages();
      messages[1].content[0] = { type: 'reasoning', text: '', providerOptions: { openai: { itemId: 'rs_empty', reasoningEncryptedContent: 'EMPTY_SUMMARY_SENTINEL' } } };
      const restored = await roundTrip({ references: events.map(refFor), messages });
      expect(manifestOf().messages[1].content.parts[0]).toEqual({ kind: 'empty', field: 'reasoning-text', providerOptions: messages[1].content[0].providerOptions });
      expect(restored).toEqual(restoredOk(messages, [['u1'], null], ['u1', 'a1']));

      for (const part of [
        { type: 'text', text: '', providerOptions: { openai: { itemId: 'msg_1', phase: 'final_answer' } } },
        { type: 'reasoning', text: '', providerOptions: { openai: { reasoningEncryptedContent: 'x', providerExecuted: true } } },
      ]) expect(await roundTrip({ references: events.map(refFor), messages: [{ role: 'assistant', content: [part] }] as any })).toEqual(UNREF);
    });

    it('provider metadata outside each part kind\'s allowlist refuses instead of being copied', async () => {
      const events = [ev('tool-use', 't1', { toolUseId: 'call_1', toolName: 'Bash', toolInput: {} })];
      writeTranscript(events);
      const call = (providerOptions: any) => [{ role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'call_1', toolName: 'Bash', input: {}, providerOptions }] }];
      for (const providerOptions of [
        { openai: { itemId: 'fc_1', providerExecuted: true } },
        { openai: { parallelToolCall: { itemId: 'fc_1', arguments: 'SMUGGLED' } } },
        { anthropic: { cacheControl: 'ephemeral' } },
      ]) expect(await roundTrip({ references: events.map(refFor), messages: call(providerOptions) as any })).toEqual(UNREF);
      writeTranscript(base);   // reasoning-only metadata on a plain text part is not that part's allowlist either
      const [user] = baseMessages();
      expect(await roundTrip({ messages: [user, { role: 'assistant', content: [{ type: 'text', text: 'answer', providerOptions: { openai: { reasoningEncryptedContent: 'LEAK' } } }] }] as any })).toEqual(UNREF);
    });

    it('an empty accepted user message is never spent as the head of a run; real user text is cited, not copied', async () => {
      const events = [ev('user-message', 'u-empty', { text: '' }), ev('user-message', 'u-real', { text: 'REAL_USER_TEXT' }), ev('user-message', 'u-next', { text: 'SECOND_USER_TEXT' })];
      writeTranscript(events);
      const messages = [{ role: 'user', content: 'REAL_USER_TEXT' }, { role: 'user', content: 'SECOND_USER_TEXT' }];
      const restored = await roundTrip({ references: events.map(refFor), messages: messages as any });
      expect(manifestOf().messages.map((m: any) => m.content)).toEqual([{ kind: 'event', uuid: 'u-real', field: 'user-text' }, { kind: 'event', uuid: 'u-next', field: 'user-text' }]);
      expect(sidecar()).not.toContain('REAL_USER_TEXT');
      expect(restored).toEqual(restoredOk(messages, [['u-real'], ['u-next']], ['u-empty', 'u-real', 'u-next']));
    });
  });

  describe('text the app injected (rules, steers) and its origin', () => {
    it('injected strings are kept as bounded literals; an oversized one refuses', async () => {
      const steer = '<steer>\nhurry up\n</steer>';
      const messages = [...baseMessages(), { role: 'user', content: steer }];
      expect(await roundTrip({ messages: messages as any })).toEqual(restoredOk(messages, [['u1'], null, null], ['u1', 'r1', 'a1']));
      expect(await roundTrip({ messages: [{ role: 'user', content: 'x'.repeat(64 * 1024 + 1) }] as any })).toEqual(UNREF);
    });

    it('a rule the app wrote and the same words a human typed stay distinct across restore and republish', async () => {
      const rule = '<project-rule source="x">same words</project-rule>';
      const human = ev('user-message', 'human-rule', { text: rule });
      writeTranscript([human]);
      const messages = [markAppGenerated({ role: 'user', content: rule } as const), { role: 'user', content: rule }];
      const check = (r: any) => {
        expect(r.ok).toBe(true);
        expect(isAppGenerated(r.messages[0])).toBe(true);
        expect(isAppGenerated(r.messages[1])).toBe(false);
        expect(summaryProvenanceNote(r.messages).match(/the message beginning/g)).toHaveLength(1);
        expect(r.eventUuids).toEqual(['human-rule']);
      };
      const restored = await roundTrip({ references: [refFor(human)], messages: messages as any });
      check(restored);
      expect(manifestOf().messages).toEqual([{ role: 'user', content: { kind: 'literal', value: rule }, appGenerated: true }, { role: 'user', content: { kind: 'event', uuid: 'human-rule', field: 'user-text' } }]);
      check(await roundTrip({ references: [refFor(human)], messages: restored.messages }));   // origin survives a second round
      expect(JSON.stringify(restored.messages)).toBe(JSON.stringify(messages));   // the private marker is not provider-visible
    });

    it('transcript-backed app messages (skill, summary, specialist report) are references, never literals', async () => {
      const events = [ev('skill-invoked', 'skill', { body: 'skill instructions' }), ev('compact-summary', 'summary', { summary: 'previous work' }),
        ev('user-message', 'injected', { text: 'helper report', injected: 'specialist-report' })];
      writeTranscript(events);
      const messages = ['skill instructions', '[Earlier conversation summary]\nprevious work', 'helper report'].map(content => markAppGenerated({ role: 'user', content } as const));
      const restored = await roundTrip({ references: events.map(refFor), messages: messages as any });
      expect(manifestOf().messages.map((m: any) => m.content)).toEqual([
        { kind: 'event', uuid: 'skill', field: 'skill-text' }, { kind: 'event', uuid: 'summary', field: 'summary-text' }, { kind: 'event', uuid: 'injected', field: 'user-text' }]);
      for (const secret of ['skill instructions', 'previous work', 'helper report']) expect(sidecar()).not.toContain(secret);
      expect(restored.messages.every(isAppGenerated)).toBe(true);
    });
  });

  describe('tool results and pictures', () => {
    it('a tool image or attachment is re-read by path on restore, and a changed file refuses', async () => {
      const image = tmpFile('shot.png', Buffer.from('pixels-v1'));
      const events = [ev('tool-result', 't2', { toolUseId: 'call_1', toolName: 'Read', toolResult: 'here it is', images: [image] }),
        ev('user-message', 'u-img', { text: 'look', attachments: [image] })];
      writeTranscript(events);
      const messages = [toolMsg([{ type: 'tool-result', toolCallId: 'call_1', toolName: 'Read', output: { type: 'content', value: [{ type: 'text', text: 'here it is' }, imgFile(fs.readFileSync(image), 'shot.png')] } }]),
        { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'file', mediaType: 'image/png', data: fs.readFileSync(image) }] }];
      expect(await roundTrip({ references: events.map(refFor), messages: messages as any })).toEqual(restoredOk(messages, [['t2'], null], ['t2', 'u-img']));
      fs.writeFileSync(image, Buffer.from('pixels-v2'));
      expect(await restore()).toEqual({ ok: false, reason: 'image-mismatch' });
      // an attachment whose bytes no accepted message names cannot be cited
      expect(await publish({ references: events.map(refFor), messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'file', mediaType: 'image/png', data: Buffer.from('stranger') }] }] as any })).toEqual({ ok: false, reason: 'unreferenced-history' });
    });

    it('a picture the session limits now call oversized refuses the restore so the host rebuilds with the honest note', async () => {
      const image = tmpFile('huge.png', pngHeader(2904, 17528));
      const events = [ev('tool-result', 't2', { toolUseId: 'call_1', toolName: 'Read', toolResult: 'here it is', images: [image] })];
      writeTranscript(events);
      const messages = [toolMsg([{ type: 'tool-result', toolCallId: 'call_1', toolName: 'Read', output: { type: 'content', value: [{ type: 'text', text: 'here it is' }, imgFile(fs.readFileSync(image), 'huge.png')] } }])];
      await expect(publish({ references: events.map(refFor), messages: messages as any })).resolves.toEqual({ ok: true });
      expect((await restore()).ok).toBe(true);
      expect(await restore({ imageLimits: IMAGE_LIMITS_OPENAI })).toEqual({ ok: false, reason: 'image-oversized' });
    });

    it('pruned and image-collapsed results are recomputed from the untouched event text; an impossible keep-length is corrupt', async () => {
      const image = tmpFile('shot.png', Buffer.from('pixels-v1'));
      const long = 'LONG_TOOL_OUTPUT'.repeat(40);
      const events = [ev('tool-result', 't1', { toolUseId: 'call_1', toolName: 'Bash', toolResult: long }),
        ev('tool-result', 't2', { toolUseId: 'call_2', toolName: 'Read', toolResult: 'see this', images: [image] })];
      writeTranscript(events);
      const messages = [toolMsg([
        { type: 'tool-result', toolCallId: 'call_1', toolName: 'Bash', output: { type: 'text', value: prunedToolResultText(long, 100) } },
        { type: 'tool-result', toolCallId: 'call_2', toolName: 'Read', output: { type: 'text', value: imageCollapsedToolResultText('see this', 'Read') } }])];
      const restored = await roundTrip({ references: events.map(refFor), messages: messages as any, transformation: { kind: 'pruned' } });
      expect(sidecar()).toContain('"keepChars":100');
      expect(sidecar()).toContain('"imageCollapsed":true');
      expect(sidecar()).not.toContain('LONG_TOOL_OUTPUT');
      expect(restored).toEqual(restoredOk(messages, [null], ['t1', 't2'], { transformation: { kind: 'pruned' } }));
      const m = manifestOf();
      m.messages[0].content.parts[0].pruned.keepChars = long.length + 1;
      fs.writeFileSync(store.manifestPath(sessionId), JSON.stringify(m));
      expect(await restore()).toEqual({ ok: false, reason: 'malformed' });
    });

    it('image notes round-trip as fields (never the sentence): oversized, mixed, unavailable, downscaled; a drifted note refuses', async () => {
      const ok = tmpFile('ok.png', pngHeader(640, 480));
      const small = tmpFile('small.png', pngHeader(610, 3686));
      const small2 = tmpFile('small2.png', pngHeader(1221, 7372));
      const big = { kind: 'oversized' as const, label: 'contact.png', width: 2904, height: 17528 };
      const events = [
        ev('tool-result', 't3', { toolUseId: 'c2', toolName: 'Read', toolResult: 'Read image', images: ['/tmp/contact.png'] }),
        ev('tool-result', 't5', { toolUseId: 'c5', toolName: 'Read', toolResult: 'Read images', images: ['/tmp/contact.png', ok] }),
        ev('user-message', 'u9', { text: 'look', attachments: ['/tmp/huge.png', '/tmp/gone.png'], modelAttachments: [small, '/tmp/gone.png'] }),
        ev('user-message', 'u10', { text: 'again', attachments: ['/tmp/contact.png'], modelAttachments: [small2], originalSizes: [{ width: 2904, height: 17528 }] }),
      ];
      writeTranscript(events);
      const messages = [
        toolMsg([{ type: 'tool-result', toolCallId: 'c2', toolName: 'Read', output: { type: 'text', value: 'Read image\n' + imageNote(big) } }]),
        toolMsg([{ type: 'tool-result', toolCallId: 'c5', toolName: 'Read', output: { type: 'content', value: [{ type: 'text', text: 'Read images\n' + imageNote(big) }, imgFile(fs.readFileSync(ok), 'ok.png')] } }]),
        { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'file', mediaType: 'image/png', data: fs.readFileSync(small) }, { type: 'text', text: imageNote({ kind: 'unavailable', label: 'gone.png', reason: 'missing' }) }] },
        { role: 'user', content: [{ type: 'text', text: 'again' }, { type: 'file', mediaType: 'image/png', data: fs.readFileSync(small2) },
          { type: 'text', text: imageNote({ kind: 'downscaled', label: 'contact.png', width: 2904, height: 17528, shownWidth: 1221, shownHeight: 7372 }) }] },
      ];
      expect(await roundTrip({ references: events.map(refFor), messages: messages as any })).toEqual(restoredOk(messages, [null, null, null, null], ['t3', 't5', 'u9', 'u10']));
      for (const word of ['"oversized"', '"downscaled"']) expect(sidecar()).toContain(word);
      for (const prose of ['above this model', 'small text may be unreadable']) expect(sidecar()).not.toContain(prose);

      writeTranscript(events.slice(0, 1));
      const drift = "Read image\n[image not attached: contact.png is 2904×17528 px, above this model's image size limit] trailing";
      expect(await publish({ references: [refFor(events[0])], messages: [toolMsg([{ type: 'tool-result', toolCallId: 'c2', toolName: 'Read', output: { type: 'text', value: drift } }])] as any })).toEqual({ ok: false, reason: 'unreferenced-history' });
    });
  });

  describe('failure handling and cleanup', () => {
    it('publish never rejects: a message that blows up while being described reports unreferenced-history', async () => {
      const exploding = [{ role: 'user', get content(): string { throw new Error('boom'); } }];
      expect(await publish({ messages: exploding as any })).toEqual({ ok: false, reason: 'unreferenced-history' });
    });

    it('a failed or oversized replacement retires the older checkpoint, and a failed unlink still reads as ineligible', async () => {
      await publish();
      const second = await store.invalidate(sessionId, 'history-mutation');
      // WHY a COUNT of literals: the sidecar copies only bounded literals, so the 16 MiB cap is reached by many, not one giant one.
      const flood = Array.from({ length: 300 }, () => ({ role: 'user', content: 'x'.repeat(60_000) }));
      expect(await store.publish(proposal({ revision: second, messages: flood as any }))).toEqual({ ok: false, reason: 'oversized' });
      expect(await restore()).toEqual({ ok: false, reason: 'ineligible' });

      let writes = 0;
      const dir = path.join(root, 'electron-user-data');
      const failing = new AcceptedHistoryStore(dir, { beforeRename: () => { if (++writes > 1) throw new Error('disk'); } });
      const third = await failing.invalidate(sessionId, 'history-mutation');
      expect(await failing.publish({ ...proposal(), revision: third })).toEqual({ ok: false, reason: 'write-failed' });
      // WHY: a failed write/rename used to leave a full-size .tmp copy behind every turn.
      expect(fs.readdirSync(path.dirname(failing.manifestPath(sessionId))).filter((n) => n.endsWith('.tmp'))).toEqual([]);
      expect(await failing.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest })).toEqual({ ok: false, reason: 'ineligible' });

      const stuck = new AcceptedHistoryStore(dir, { unlink: () => { throw new Error('busy'); } });
      expect(await stuck.remove(sessionId)).toEqual({ ok: false, reason: 'unlink-failed' });
      expect(await stuck.restore({ sessionId, transcriptPath: transcript, binding, assemblyDigest })).toEqual({ ok: false, reason: 'ineligible' });
    });

    it('remove() takes the fence with the manifest; the sweep finishes past an undecodable name and clears fences with no manifest', async () => {
      const revision = await store.invalidate(sessionId, 'history-mutation');
      await store.publish(proposal({ revision }));
      const dir = path.dirname(store.manifestPath(sessionId));
      expect(fs.readdirSync(dir).sort()).toEqual([`${sessionId}.eligibility.json`, `${sessionId}.manifest.json`]);
      await expect(store.remove(sessionId)).resolves.toEqual({ ok: true });
      expect(fs.readdirSync(dir)).toEqual([]);
      expect(store.currentRevision(sessionId)).toBe(revision + 1);   // the in-memory fence still beats a stale in-flight publish

      await publish();
      fs.writeFileSync(path.join(dir, '%E0%A4%A.manifest.json'), '{}');   // a name decodeURIComponent THROWS on
      fs.writeFileSync(path.join(dir, 'gone.eligibility.json'), JSON.stringify({ v: 1, sessionId: 'gone', revision: 1, eligible: false, reason: 'x' }));
      fs.rmSync(transcript);
      await store.cleanupOrphans();
      expect(fs.readdirSync(dir).sort()).toEqual(['%E0%A4%A.manifest.json']);
    });
  });

  describe('the incremental transcript reader', () => {
    const big = (kb: number) => JSON.stringify({ type: 'user-message', uuid: 'large', data: { text: 'x'.repeat(kb * 1024) } }) + '\n';
    const cache = () => (store.reader as any).cache as Map<string, { bytes: number; check: Buffer }>;
    const stats = () => ({ ...store.reader.stats });
    const publishExtra = () => publish({ references: [...base.slice(0, 3), ...extra].map(refFor), messages: extraMessages() as any });

    it('a growing transcript is read incrementally yet restores against the whole-file digest', async () => {
      await expect(publish()).resolves.toEqual({ ok: true });
      expect(stats()).toEqual({ full: 1, incremental: 0 });
      append(extra);
      await expect(publishExtra()).resolves.toEqual({ ok: true });
      expect(stats()).toEqual({ full: 1, incremental: 1 });
      expect((await restore()).eventUuids).toEqual(['u1', 'r1', 'a1', 'u2', 'a2']);
    });

    it.each([
      // WHY the header case appends nothing first: the rewrite must GROW the file, so only the prefix check can notice it.
      ['its header was rewritten', () => fs.writeFileSync(transcript, [JSON.stringify({ v: 1, sessionId, title: 'renamed later' }), ...base.map(e => JSON.stringify(e)), ''].join('\n'))],
      ['it shrank', () => { writeTranscript(base); }],
    ])('is re-read in full when %s', async (name, change) => {
      if (name === 'it shrank') append(extra);
      await expect(publish()).resolves.toEqual({ ok: true });
      change();
      await expect(publish()).resolves.toEqual({ ok: true });
      expect(stats()).toEqual({ full: 2, incremental: 0 });
      expect((await restore()).ok).toBe(true);
    });

    it('a duplicate uuid appended later fails the publish', async () => {
      await publish();
      append([ev('user-message', 'u1', { text: 'again' })]);
      expect(await publish()).toEqual({ ok: false, reason: 'unreferenced-history' });
    });

    it('a torn tail counts in the digest but is never cached; a junk middle line is skipped and later events stay citable', async () => {
      await publish();
      fs.appendFileSync(transcript, '{"type":"user-message","sessionId":"' + sessionId + '","uuid":"u2","data":{"te');
      await expect(publish()).resolves.toEqual({ ok: true });
      expect((await restore()).ok).toBe(true);   // the manifest digest covers the torn tail
      fs.appendFileSync(transcript, 'xt":"more"}}\n');
      await expect(publish()).resolves.toEqual({ ok: true });
      expect(stats().full).toBe(1);

      // WHY (2026-09-16): a crash-sealed torn record once made every later publish unreferenced for good.
      writeTranscript(base);
      await publish();
      fs.appendFileSync(transcript, '{"type":"user-message","sessionId":"x","uuid":"torn","data":{"te\n');
      append(extra);
      const before = stats();
      await expect(publishExtra()).resolves.toEqual({ ok: true });
      expect((await restore()).eventUuids).toEqual(['u1', 'r1', 'a1', 'u2', 'a2']);
      await expect(publishExtra()).resolves.toEqual({ ok: true });
      expect(stats().incremental).toBeGreaterThanOrEqual(before.incremental + 2);   // the cached prefix survived the junk line
    });

    it('remove() and releaseSession() forget the cached prefix, without cutting short a publish already queued', async () => {
      await publish();
      await store.remove(sessionId);
      await expect(publish()).resolves.toEqual({ ok: true });
      expect(stats().full).toBe(2);

      let entered!: () => void; let unblock!: () => void;
      const started = new Promise<void>(r => { entered = r; });
      const gate = new Promise<void>(r => { unblock = r; });
      store = new AcceptedHistoryStore(path.join(root, 'electron-user-data'), { beforeRename: async () => { entered(); await gate; } });
      const publication = store.publish(proposal());
      await started;
      const releasing: Promise<void> = (store as any).releaseSession(sessionId);
      unblock();
      await expect(publication).resolves.toEqual({ ok: true });
      await releasing;
      expect(cache().has(transcript)).toBe(false);
      expect((store as any).transcriptBySession.has(sessionId)).toBe(false);
      expect((await restore()).ok).toBe(true);
    });

    it('keeps only a small independent suffix per cold transcript, and bounds the whole cache', async () => {
      fs.appendFileSync(transcript, big(128));
      await store.reader.read(transcript);
      const hit = cache().get(transcript)!;
      expect(hit.check.length).toBe(4096);
      // Compared with an independent copy: allocator padding varies, so a fixed ceiling would test Node, not retention.
      expect(hit.check.buffer.byteLength).toBeLessThanOrEqual(Buffer.from(Buffer.alloc(4096)).buffer.byteLength);
      expect(hit.check.buffer.byteLength).toBeLessThan(fs.statSync(transcript).size);

      for (let i = 0; i < 6; i++) {
        const file = path.join(root, `cached-${i}.jsonl`);
        fs.writeFileSync(file, big(12 * 1024));
        expect((await store.reader.read(file))?.events.has('large')).toBe(true);
      }
      expect([...cache().values()].reduce((sum, e) => sum + e.bytes, 0)).toBeLessThanOrEqual(64 * 1024 * 1024);
      fs.appendFileSync(transcript, big(17 * 1024).replace('"large"', '"huge"'));
      expect((await store.reader.read(transcript))?.events.has('huge')).toBe(true);   // too big to cache, still read in full
      expect(cache().has(transcript)).toBe(false);
    });
  });
});
