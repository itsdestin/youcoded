// Reopening a saved chat: the model's memory is rebuilt from the saved transcript alone. The rebuild must equal what
// the live session remembered (the arbiter of every grouping choice in harness-session.ts AND history-rebuild.ts),
// never leave a tool call without its answer, honour /clear, re-read pictures, and restore from a compaction summary.
import { describe, it, expect, vi } from 'vitest';
import { HarnessSession } from '../src/main/harness/harness-session';
import { rebuildHistory, rebuildHistoryWithOrigins, restorePortableHistory, hasUnpairedToolCalls, rebuildImagePaths } from '../src/main/harness/history-rebuild';
import { isAppGenerated } from '../src/main/harness/compaction';
import { compactionSourceDigest } from '../src/main/harness/compaction-record';
import { imageNote, type ImageReadResult } from '../src/main/harness/image-support';
import type { TranscriptEvent, TranscriptEventType, DataOf, EventOf } from '../src/shared/types';
import type { AskDecision } from '../src/main/harness/permission-broker';
import { MockLanguageModelV4 } from 'ai/test';
import { textChunks, toolCallChunk, finishChunk, stream, scriptedModel } from './helpers/scripted-model';
import { fakeTool, makeOpts } from './helpers/harness-fakes';
import { ALLOW, ASK, ofType } from './helpers/harness-turn';
import { liveTurn, throughStore } from './helpers/reopened-chat';
import { ev } from './helpers/transcript-events';

const toolStep = (...calls: Array<[string, string, object]>) =>
  stream(...calls.map(([id, name, input]) => toolCallChunk(id, name, input)), finishChunk('tool-calls'));
const done = (id: string, text: string) => stream(...textChunks(id, text), finishChunk('stop'));
const callsAndResults = (msgs: any[]) => {
  const calls = new Set<string>(); const results = new Set<string>();
  for (const m of msgs) for (const p of Array.isArray(m.content) ? m.content : []) {
    if (p?.type === 'tool-call') calls.add(p.toolCallId);
    if (p?.type === 'tool-result') results.add(p.toolCallId);
  }
  return { calls: [...calls].sort(), results: [...results].sort() };
};
const canceled = async (): Promise<AskDecision> => ({ behavior: 'canceled' });

describe('a reopened chat remembers exactly what the live chat did', () => {
  const Read = () => [fakeTool('Read')];
  const cases: Array<{ name: string; script: any[][]; opts?: () => any; shape?: (live: any[]) => void }> = [
    { name: 'plain exchange', script: [done('a', 'Hi there')], opts: () => ({}),
      shape: live => expect(live).toEqual([{ role: 'user', content: 'go' }, { role: 'assistant', content: [{ type: 'text', text: 'Hi there' }] }]) },
    { name: 'step 2 text does not merge into the step 1 message',
      script: [stream(...textChunks('a', 'step1'), toolCallChunk('c1', 'Read', { file_path: 'a' }), finishChunk('tool-calls')),
        stream(...textChunks('b', 'step2'), toolCallChunk('c2', 'Read', { file_path: 'b' }), finishChunk('tool-calls')), done('c', 'final')],
      shape: live => expect(live.filter(m => m.role === 'assistant').map(m => m.content.filter((p: any) => p.type === 'text').map((p: any) => p.text).join(''))).toEqual(['step1', 'step2', 'final']) },
    { name: 'parallel calls share one assistant message and one tool message',
      script: [stream(...textChunks('a', 'reading two'), toolCallChunk('c1', 'Read', { file_path: 'a' }), toolCallChunk('c2', 'Read', { file_path: 'b' }), finishChunk('tool-calls')), done('b', 'done')],
      shape: live => { expect(live[1].content.map((p: any) => p.type)).toEqual(['text', 'tool-call', 'tool-call']); expect(live[2].content).toHaveLength(2); } },
    { name: 'two streamed text blocks fold into one text part',
      script: [stream(...textChunks('p1', 'Hello '), ...textChunks('p2', 'world'), toolCallChunk('c1', 'Read', { file_path: 'x' }), finishChunk('tool-calls')), done('p3', 'done')],
      shape: live => expect(live[1].content[0]).toEqual({ type: 'text', text: 'Hello world' }) },
    { name: 'a blank step that was silently re-run leaves only the retry',
      script: [stream(...textChunks('t0', '\n  \n'), finishChunk('stop')), stream(...textChunks('t0', 'recovered'), finishChunk('stop'))],
      shape: live => expect(live[1].content).toEqual([{ type: 'text', text: 'recovered' }]) },
    { name: 'a turn ending on blank steps leaves no blank assistant message',
      script: [stream(...textChunks('t0', '\n'), finishChunk('stop')), stream(...textChunks('t1', '  '), finishChunk('stop'))],
      shape: live => expect(live).toEqual([{ role: 'user', content: 'go' }]) },
    { name: 'a canceled permission ask on parallel calls still answers both',
      script: [toolStep(['c1', 'Write', { file_path: 'a' }], ['c2', 'Write', { file_path: 'b' }])],
      opts: () => ({ tools: [fakeTool('Write')], decide: async () => ASK, askUser: canceled }),
      shape: live => expect(callsAndResults(live)).toEqual({ calls: ['c1', 'c2'], results: ['c1', 'c2'] }) },
  ];
  it.each(cases)('$name', async ({ script, opts, shape }) => {
    const { live, events, saved } = await liveTurn(scriptedModel(script), opts ? opts() : { tools: Read(), decide: async () => ALLOW });
    expect(rebuildHistory(events)).toEqual(live);   // the raw stream
    expect(rebuildHistory(saved)).toEqual(live);    // the production path: saved and read back
    shape?.(live);
  });

  it('keeps completed and unstarted results when a later permission check throws, and never re-runs them on resume', async () => {
    const executed: string[] = [];
    const read = fakeTool('Read', { onExecute: (a: { file_path: string }) => { executed.push(a.file_path); return { text: `read ${a.file_path}` }; } });
    const seen: any[] = [];
    let decisions = 0;
    const model = scriptedModel([toolStep(['c1', 'Read', { file_path: 'a.ts' }], ['c2', 'Read', { file_path: 'b.ts' }], ['c3', 'Read', { file_path: 'c.ts' }]), done('n', 'recovered')], seen);
    const { session, events, live, saved } = await liveTurn(model, { tools: [read], decide: async () => { if (++decisions === 2) throw new Error('permission store EACCES'); return ALLOW; } }, 'first');
    expect(rebuildHistory(saved)).toEqual(live);
    const results = live.filter(m => m.role === 'tool').at(-1).content;
    expect(results.map((p: any) => p.toolCallId)).toEqual(['c1', 'c2', 'c3']);
    expect(results[0].output.value).toBe('read a.ts');
    expect(results[1].output.value).toContain('EACCES');
    expect(results[2].output.value).toMatch(/not run/i);
    expect(executed).toEqual(['a.ts', 'c.ts']);
    await session.send('next');
    expect(executed).toEqual(['a.ts', 'c.ts']);
    expect(rebuildHistory(await throughStore(events))).toEqual((session as any).history);
  });

  it('replays a busy correction after paired unstarted calls', async () => {
    const queue = [{ id: 'correction', text: 'use the other file', attachments: [] }];
    const model = scriptedModel([toolStep(['c1', 'Read', { file_path: 'a' }], ['c2', 'Read', { file_path: 'b' }]), done('d', 'revised')]);
    const { session, events, live, saved } = await liveTurn(model, { tools: Read(), decide: async () => ALLOW, takeReadyBusyMessage: () => queue.shift() }, 'original');
    expect(rebuildHistory(saved)).toEqual(live);
    expect(ofType(saved, 'user-message').map(e => e.data.text)).toEqual(['original', 'use the other file']);
    expect(session.acceptedHistory().eventUuids).toContain(ofType(events, 'user-message').find(e => e.data.text === 'use the other file')!.uuid);
  });

  it('points each message at the saved events it came from, so a later summary can cut at the right place', async () => {
    const model = scriptedModel([stream(...textChunks('a', 'Let me read.'), toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls')), done('b', 'All done.')]);
    const { live, saved } = await liveTurn(model, { tools: Read(), decide: async () => ALLOW });
    const rebuilt = rebuildHistoryWithOrigins(saved);
    expect(rebuilt.messages).toEqual(live);
    const byType = (t: string) => saved.filter(e => e.type === t).map(e => e.uuid);
    expect(rebuilt.origins).toEqual([byType('user-message'), [byType('assistant-text')[0], ...byType('tool-use')], byType('tool-result'), [byType('assistant-text')[1]]]);
    const resumed = new HarnessSession(makeOpts({}), async () => model as any);
    resumed.seedHistory(rebuilt.messages, { eventUuids: saved.map(e => e.uuid), messageOrigins: rebuilt.origins });
    expect((resumed as any).modelHistory.firstEventForCut(3)).toBe(byType('assistant-text')[1]);
  });

  it('an interrupted partial answer is remembered with the same words, though in list form', async () => {
    const never = new ReadableStream({ start(c) {
      c.enqueue({ type: 'stream-start', warnings: [] }); c.enqueue({ type: 'text-start', id: 'p1' });
      c.enqueue({ type: 'text-delta', id: 'p1', delta: 'partial answer' });
    } });
    const session = new HarnessSession(makeOpts({}), async () => new MockLanguageModelV4({ doStream: async () => ({ stream: never as any }) }) as any);
    const events: TranscriptEvent[] = []; session.on('transcript-event', (e: TranscriptEvent) => events.push(e));
    const sent = session.send('go');
    await vi.waitFor(() => expect(events.some(e => e.type === 'assistant-text')).toBe(true));
    session.interrupt(); await sent;
    const live = (session as any).history as any[];
    const rebuilt = rebuildHistory(events);
    // WHY: the live push is a bare string and the rebuild a one-part list: the one documented difference.
    expect(rebuilt).not.toEqual(live);
    const flat = (m: any) => typeof m.content === 'string' ? m.content : m.content.map((p: any) => p.text).join('');
    expect(rebuilt.map(m => m.role)).toEqual(live.map(m => m.role));
    expect(rebuilt.map(flat)).toEqual(live.map(flat));
    expect(flat(rebuilt.at(-1))).toBe('partial answer');
  });

  it('a resumed session starts with no read-before-edit records or todos', () => {
    const session = new HarnessSession(makeOpts({ tools: Read() }), async () => ({} as any));
    (session as any).readRegistry.set('C:/proj/a.ts', '3:stale'); (session as any).todos.push({ content: 'stale', status: 'pending', activeForm: 'x' });
    session.seedHistory(rebuildHistory([ev('user-message', { text: 'hi' }), ev('assistant-text', { text: 'ok', partId: 'p1' }), ev('turn-complete', {})]));
    expect((session as any).readRegistry.size).toBe(0);
    expect((session as any).todos).toHaveLength(0);
    expect((session as any).history).toHaveLength(2);
  });
});

describe('saved events that never became model memory, and ones that need care', () => {
  const E = (type: string, data: any, uuid = type): TranscriptEvent => ({ type: type as any, sessionId: 's-1', uuid, timestamp: 0, data });

  it('never gives the model a saved session-error (the record behind the red error note)', () => {
    const at = (type: string, data: any, uuid: string) => ({ type, sessionId: 's-1', uuid, timestamp: 0, data }) as any;
    const events = [at('user-message', { text: 'hi' }, 'u1'), at('assistant-text', { text: 'yo', partId: 'p' }, 'a1'), at('turn-complete', { stopReason: 'end_turn' }, 't1'),
      at('user-message', { text: 'again' }, 'u2'), at('session-error', { text: 'boom', errorCode: 'x' }, 'e1')];
    expect(rebuildHistory(events)).toEqual(rebuildHistory(events.filter((e) => e.type !== 'session-error')));
  });

  it('skips thinking, display-only markers and unknown future types', () => {
    expect(rebuildHistory([E('user-message', { text: 'q' }), E('assistant-thinking', { text: 'reasoning', partId: 'r1' }),
      E('assistant-text', { text: 'answer', partId: 'p1' }), E('compact-summary', { summary: 'x' }), E('future-unknown-type', { text: 'ignore' }),
      E('turn-complete', {})])).toEqual([{ role: 'user', content: 'q' }, { role: 'assistant', content: [{ type: 'text', text: 'answer' }] }]);
  });

  it('a skipped blank assistant message leaves messages and origins lined up', () => {
    const { messages, origins } = rebuildHistoryWithOrigins([E('user-message', { text: 'go' }, 'u1'), E('assistant-text', { text: '\n  ', partId: 'p0' }, 'blank'),
      E('user-message', { text: 'again' }, 'u2'), E('assistant-text', { text: 'hi', partId: 'p1' }, 'real')]);
    expect(messages.map(m => m.role)).toEqual(['user', 'user', 'assistant']);
    expect(origins).toEqual([['u1'], ['u2'], ['real']]);
  });

  it('a skill invocation enters memory as its instructions (plus arguments), marked app-generated', () => {
    const out = rebuildHistory([E('skill-invoked', { name: 's', body: 'DO-IT', args: 'now' }), E('skill-invoked', { name: 'empty' })]);
    expect(out).toHaveLength(1);
    expect(isAppGenerated(out[0])).toBe(true);
    expect(out[0].content).toContain('DO-IT');
    expect(out[0].content).toContain('now');
  });

  it('a retry-discarded part is dropped but a same-id replacement and a finished earlier step stay', () => {
    const abandoned = E('assistant-text', { text: 'abandoned', partId: 'text-0' }, 'a1');
    const drop = E('assistant-thinking', { dropPart: { partIds: ['text-0'] } }, 'drop');
    const replacement = E('assistant-text', { text: 'replacement', partId: 'text-0' }, 'a2');
    expect(rebuildHistory([abandoned, drop, replacement, E('turn-complete', {})]).map(m => m.content)).toEqual([[{ type: 'text', text: 'replacement' }]]);
    const prior = E('assistant-text', { text: 'completed step', partId: 'text-0' }, 'prior');
    const use = E('tool-use', { toolUseId: 'k', toolName: 'Read', toolInput: {} }, 'use');
    const res = E('tool-result', { toolUseId: 'k', toolName: 'Read', toolResult: 'ok' }, 'res');
    const text = JSON.stringify(rebuildHistory([prior, use, res, abandoned, drop, replacement]));
    expect(text).toContain('completed step'); expect(text).not.toContain('abandoned'); expect(text).toContain('replacement');
  });

  it('/clear drops everything before it, including an unanswered call', () => {
    const out = rebuildHistoryWithOrigins([E('user-message', { text: 'old' }, 'u0'), E('tool-use', { toolUseId: 'c', toolName: 'Read', toolInput: {} }),
      E('context-clear', {}), E('user-message', { text: 'new' }, 'u1')]);
    expect(out.messages).toEqual([{ role: 'user', content: 'new' }]);
    expect(out.origins).toEqual([['u1']]);
  });

  it('marks an injected message as app-generated, unlike a typed one', () => {
    const [typed, injected] = rebuildHistory([E('user-message', { text: 'typed' }), E('turn-complete', {}), E('user-message', { text: 'injected', injected: true })]);
    expect(isAppGenerated(injected)).toBe(true);
    expect(isAppGenerated(typed)).toBe(false);
  });
});

describe('every tool call is answered after a reopen, even after a crash', () => {
  const call = (id: string) => ev('tool-use', { toolUseId: id, toolName: 'Read', toolInput: { file_path: id } }, { uuid: `call-${id}` });
  const result = (id: string, uuid = `result-${id}`) => ev('tool-result', { toolUseId: id, toolName: 'Read', toolResult: `output-${uuid}`, isError: false }, { uuid });
  const unknown = { type: 'text', value: expect.stringMatching(/completion unknown/) };

  it('a crash at the end of the log gets a "may have run, check first" answer and no blind-retry wording', async () => {
    const events = [ev('user-message', { text: 'go' }), ev('assistant-text', { text: 'running', partId: 'p1' }),
      ev('tool-use', { toolUseId: 'c1', toolName: 'Bash', toolInput: { command: 'sleep 9' } })];
    for (const rebuilt of [rebuildHistory(events), rebuildHistory(await throughStore(events))]) {
      expect(rebuilt.map(m => m.role)).toEqual(['user', 'assistant', 'tool']);
      const answer = (rebuilt[2].content as any[])[0];
      expect(answer).toMatchObject({ toolCallId: 'c1', toolName: 'Bash', output: unknown });
      expect(answer.output.value).toMatch(/inspect current state before retrying/);
      expect(answer.output.value).not.toMatch(/never completed|Canceled:/);
    }
  });

  it('an unanswered call in the middle of the log is answered before the next user message', () => {
    const rebuilt = rebuildHistory([ev('user-message', { text: 'go' }), call('c1'), ev('user-message', { text: 'again' }), ev('assistant-text', { text: 'reply', partId: 'p2' }), ev('turn-complete', {})]);
    expect(rebuilt.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'user', 'assistant']);
    expect((rebuilt[2].content as any[])[0].output).toMatchObject(unknown);
  });

  it('lone saved outputs are omitted, and the saved events are never modified', () => {
    const events = [result('lost'), ev('user-message', { text: 'continue' }, { uuid: 'user' })];
    const before = structuredClone(events);
    expect(rebuildHistoryWithOrigins(events)).toEqual({ messages: [{ role: 'user', content: 'continue' }], origins: [['user']] });
    expect(events).toEqual(before);
  });

  it('a parallel group drops stray and duplicate outputs, fills the missing one, and marks the changed message as unbacked', () => {
    const events = [call('a'), call('b'), call('missing'), result('a'), result('lost'), result('a', 'duplicate-a'), result('b')];
    const before = structuredClone(events);
    const { messages, origins } = rebuildHistoryWithOrigins(events);
    const outputs = messages[1].content as any[];
    expect(messages).toHaveLength(2);
    expect(outputs.map(p => p.toolCallId)).toEqual(['a', 'b', 'missing']);
    expect(outputs.map(p => p.output.value).slice(0, 2)).toEqual(['output-result-a', 'output-result-b']);
    expect(outputs[2].output).toMatchObject(unknown);
    expect(origins).toEqual([['call-a', 'call-b', 'call-missing'], null]);
    expect(events).toEqual(before);
  });

  it('a fully answered group keeps its messages and origins as saved', () => {
    const { messages, origins } = rebuildHistoryWithOrigins([call('a'), call('b'), result('b'), result('a')]);
    expect((messages[1].content as any[]).map(p => p.toolCallId)).toEqual(['b', 'a']);
    expect(origins).toEqual([['call-a', 'call-b'], ['result-b', 'result-a']]);
  });

  it.each(['user', 'clear', 'skill'] as const)('a result is never matched to a call across a %s barrier', barrier => {
    const boundary = barrier === 'user' ? ev('user-message', { text: 'new turn' }, { uuid: 'boundary' })
      : barrier === 'clear' ? ev('context-clear', {}, { uuid: 'boundary' }) : ev('skill-invoked', { body: 'skill instructions', name: 't' } as any, { uuid: 'boundary' });
    const { messages, origins } = rebuildHistoryWithOrigins([call('a'), boundary, result('a')]);
    expect(JSON.stringify(messages)).not.toContain('output-result-a');
    if (barrier === 'clear') expect(messages).toEqual([]);
    else {
      expect(messages.map(m => m.role)).toEqual(['assistant', 'tool', 'user']);
      expect((messages[1].content as any[])[0].output).toMatchObject(unknown);
      expect(origins).toEqual([['call-a'], null, ['boundary']]);
    }
  });

  it('hasUnpairedToolCalls spots a call before a user message, a cut tail and a half-answered group, and passes a complete history', () => {
    const c = (id: string) => ({ type: 'tool-call', toolCallId: id, toolName: 'Bash', input: {} });
    const r = (id: string) => ({ type: 'tool-result', toolCallId: id, toolName: 'Bash', output: { type: 'text', value: 'ok' } });
    const bad: any[][] = [
      [{ role: 'user', content: 'go' }, { role: 'assistant', content: [c('c1')] }, { role: 'user', content: 'next' }],
      [{ role: 'assistant', content: [c('c1')] }],
      [{ role: 'assistant', content: [c('c1'), c('c2')] }, { role: 'tool', content: [r('c1')] }],
    ];
    for (const h of bad) expect(hasUnpairedToolCalls(h as any)).toBe(true);
    expect(hasUnpairedToolCalls([{ role: 'user', content: 'go' }, { role: 'assistant', content: [c('c1'), c('c2')] }, { role: 'tool', content: [r('c1'), r('c2')] }, { role: 'assistant', content: 'done' }] as any)).toBe(false);
    expect(hasUnpairedToolCalls([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }] as any)).toBe(false);
  });
});

describe('pictures are re-read from disk on reopen', () => {
  const reader = (p: string): ImageReadResult =>
    p.endsWith('derived.png') ? { ok: true, mediaType: 'image/png', data: Buffer.from('small!'), width: 1221, height: 7372 }
      : p.endsWith('ok.png') ? { ok: true, mediaType: 'image/png', data: Buffer.from('png!') }
      : p.endsWith('huge.png') ? { ok: false, reason: 'oversized', width: 2904, height: 17528 }
      : { ok: false, reason: 'missing' };
  const E = (type: string, data: any) => ({ type, sessionId: 's', uuid: crypto.randomUUID(), timestamp: 1, data }) as any;
  const PNG = { type: 'file', mediaType: 'image/png', data: Buffer.from('png!') };
  const note = (n: Parameters<typeof imageNote>[0]) => ({ type: 'text', text: imageNote(n) });
  const gone = note({ kind: 'unavailable', label: 'gone.png', reason: 'missing' });
  const huge = note({ kind: 'oversized', label: 'huge.png', width: 2904, height: 17528 });

  const userCases: Array<[string, any, any[] | string]> = [
    ['a readable picture comes back as a file part', { attachments: ['/tmp/ok.png'] }, [PNG]],
    ['a vanished picture becomes a note naming it, not silence', { attachments: ['/tmp/gone.png'] }, [gone]],
    ['one vanished among several keeps the readable one', { attachments: ['/tmp/ok.png', '/tmp/gone.png'] }, [PNG, gone]],
    ['over-limit pictures are refused with a note, in order', { attachments: ['/tmp/huge.png', '/tmp/ok.png', '/tmp/gone.png'] }, [PNG, huge, gone]],
    ['the prepared copy is read in place of the original', { attachments: ['/tmp/huge.png'], modelAttachments: ['/tmp/cache/ok.png'] }, [PNG]],
    ['a PDF or text attachment is skipped silently', { attachments: ['/tmp/notes.pdf', '/tmp/a.txt'] }, 'plain'],
  ];
  it.each(userCases)('%s', (_n, data, parts) => {
    const out = rebuildHistory([E('user-message', { text: 'see', ...data })], reader);
    expect(out).toEqual([{ role: 'user', content: parts === 'plain' ? 'see' : [{ type: 'text', text: 'see' }, ...(parts as any[])] }]);
  });

  it('names exactly the pictures the rebuild reads: model copies over originals, nothing from before /clear', () => {
    const at = (uuid: string, type: string, data: any) => ({ type, sessionId: 's-1', uuid, timestamp: 0, data }) as any;
    const events = [
      at('u0', 'user-message', { text: 'old', attachments: ['/p/before-clear.png'] }),
      at('c', 'context-clear', {}),
      at('u1', 'user-message', { text: 'look', attachments: ['/p/original.png'], modelAttachments: ['/cache/copy.png'] }),
      at('u2', 'user-message', { text: 'and this', attachments: ['/p/plain.jpg'] }),
      at('t1', 'tool-use', { toolUseId: 'x', toolName: 'Read', toolInput: {} }),
      at('r1', 'tool-result', { toolUseId: 'x', toolName: 'Read', toolResult: 'ok', images: ['/p/tool.png'] }),
    ];
    const read: string[] = [];
    rebuildHistory(events, (p) => { read.push(p); return { ok: false, reason: 'missing' }; });
    expect(rebuildImagePaths(events).sort()).toEqual([...read].sort());
    expect(read).not.toContain('/p/original.png');
  });

  it('with no reader a message stays plain text', () => {
    expect(rebuildHistory([E('user-message', { text: 'hi', attachments: ['/tmp/ok.png'] })])).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('a shrunken prepared copy is described as shrunk, naming the original; no stored size or no real shrink means no such note', () => {
    const shrunk = rebuildHistory([E('user-message', { text: 'see', attachments: ['/tmp/contact.png', '/tmp/a.txt'], modelAttachments: ['/tmp/cache/abc-derived.png', '/tmp/a.txt'], originalSizes: [{ width: 2904, height: 17528 }, null] })], reader);
    expect(shrunk[0].content).toEqual([{ type: 'text', text: 'see' }, { type: 'file', mediaType: 'image/png', data: Buffer.from('small!') },
      note({ kind: 'downscaled', label: 'contact.png', width: 2904, height: 17528, shownWidth: 1221, shownHeight: 7372 })]);
    const same = (p: string): ImageReadResult => ({ ok: true, mediaType: 'image/png', data: Buffer.from(p), width: 640, height: 480 });
    for (const extra of [{}, { originalSizes: [{ width: 640, height: 480 }] }]) {
      const out = rebuildHistory([E('user-message', { text: 'a', attachments: ['/tmp/x.png'], modelAttachments: ['/tmp/cache/x.png'], ...extra })], same);
      expect((out[0] as any).content.filter((c: any) => c.type === 'text')).toHaveLength(1);
    }
  });

  const pair = (result: any) => [E('tool-use', { toolUseId: 't1', toolName: 'Read', toolInput: {} }),
    E('tool-result', { toolUseId: 't1', toolName: 'Read', toolResult: 'Read image', ...result }), E('turn-complete', {})];
  const output = (events: any[], r?: any) => (rebuildHistory(events, r).find(m => m.role === 'tool') as any).content[0].output;

  it('a picture a tool returned comes back in the live shape, named by its own or its original name', () => {
    const file = (filename: string) => ({ type: 'file', mediaType: 'image/png', filename, data: { type: 'data', data: Buffer.from('png!') } });
    expect(output(pair({ images: ['/tmp/ok.png'] }), reader)).toEqual({ type: 'content', value: [{ type: 'text', text: 'Read image' }, file('ok.png')] });
    expect(output(pair({ images: ['/cache/0123-ok.png'], imageLabels: ['contact.png'] }), reader).value[1]).toMatchObject({ filename: 'contact.png' });
    expect(output(pair({ images: ['/tmp/ok.png', '/tmp/gone.png'] }), reader).value).toEqual([{ type: 'text', text: 'Read image\n[image no longer available: gone.png]' }, file('ok.png')]);
  });

  it('a vanished or over-limit tool picture is a named note in plain text; with no reader the output is plain', () => {
    expect(output(pair({ images: ['/tmp/gone.png'] }), reader)).toEqual({ type: 'text', value: 'Read image\n[image no longer available: gone.png]' });
    expect(output(pair({ images: ['/tmp/shots/huge.png'] }), reader)).toEqual({ type: 'text', value: `Read image\n${huge.text}` });
    expect(output(pair({ images: ['/tmp/ok.png'] }))).toEqual({ type: 'text', value: 'Read image' });
  });
});

describe('restoring from a compaction summary', () => {
  const event = <T extends TranscriptEventType>(uuid: string, type: T, data: DataOf<T>): EventOf<T> => ev(type, data, { uuid, sessionId: 's-1', timestamp: 0 });
  const user = (uuid: string, text: string) => event(uuid, 'user-message', { text });
  const ref = (e: TranscriptEvent) => ({ eventUuid: e.uuid, anchorUuid: e.uuid, type: e.type, start: 0, end: JSON.stringify(e.data).length });
  const old = user('old', 'SECRET-before-summary');
  const tail = user('tail', 'retained');
  const summary = (uuid = 'sum', resume: any = ref(tail), covered: any = ref(old), source: TranscriptEvent[] = [old, tail]) => {
    const marker = event(uuid, 'compact-summary', { summary: 'memory', compactionRecord: { v: 1, generation: 1, sourceRevision: 2, resumeFrom: resume, coveredThrough: covered } });
    marker.data.compactionRecord!.sourceDigest = compactionSourceDigest(source, marker.data.summary!, marker.data.compactionRecord!);
    return marker;
  };
  const contents = (r: ReturnType<typeof restorePortableHistory>) => r?.messages.map(m => m.content);
  const SUMMARY = '[Earlier conversation summary]\nmemory';

  it('keeps the summary, the retained suffix and later turns once, with their origins, and nothing retired', () => {
    const restored = restorePortableHistory([old, tail, summary(), user('after', 'later')]);
    expect(contents(restored)).toEqual([SUMMARY, 'retained', 'later']);
    expect(restored?.origins).toEqual([['sum'], ['tail'], ['after']]);
    expect(restored?.eventUuids).toEqual(['sum', 'tail', 'after']);
    expect(restored?.generation).toBe(1);
    expect(JSON.stringify(restored?.messages)).not.toContain('SECRET');
  });

  it('refuses a cut that is shifted, torn, missing, retyped, reordered, cross-chat or digest-damaged, and says why', () => {
    for (const bad of [{ ...ref(tail), start: 1 }, { ...ref(tail), end: ref(tail).end - 1 }, { ...ref(tail), anchorUuid: 'missing' }, { ...ref(tail), type: 'tool-result' }])
      expect(restorePortableHistory([old, tail, summary('sum', bad)])).toBeNull();
    expect(restorePortableHistory([tail, old, summary()])).toBeNull();
    expect(restorePortableHistory([old, tail, { ...summary(), sessionId: 'another' }])).toBeNull();
    const damaged = summary(); damaged.data.compactionRecord!.sourceDigest = '0'.repeat(64);
    const reasons: string[] = [];
    expect(restorePortableHistory([old, tail, damaged], undefined, r => reasons.push(r))).toBeNull();
    expect(reasons).toEqual(['invalid-record']);
    const later = user('later', 'also covered?');
    const shifted = summary('shifted', ref(tail), ref(old), [old, tail, later]);
    shifted.data.compactionRecord!.resumeFrom = ref(later);
    expect(restorePortableHistory([old, tail, later, shifted])).toBeNull();
  });

  it('falls back to an earlier valid summary but never reaches back across /clear', () => {
    const bad = summary('bad', { ...ref(tail), start: 2 });
    expect(restorePortableHistory([old, tail, summary(), bad, user('after', 'later')])?.eventUuids).toEqual(['sum', 'tail', 'after']);
    expect(restorePortableHistory([old, tail, summary(), event('clear', 'context-clear', {}), bad])).toBeNull();
  });

  it('a second compaction retires the first summary', () => {
    const later = user('later', 'next'); const first = summary();
    const next = summary('next', ref(later), ref(tail), [old, tail, first, later]);
    next.data.summary = 'new memory'; next.data.compactionRecord!.generation = 2;
    next.data.compactionRecord!.sourceDigest = compactionSourceDigest([old, tail, first, later], 'new memory', next.data.compactionRecord!);
    const restored = restorePortableHistory([old, tail, first, later, next, user('last', 'post')]);
    expect(contents(restored)).toEqual(['[Earlier conversation summary]\nnew memory', 'next', 'post']);
    expect(restored?.generation).toBe(2);
  });

  it('checks streamed-part anchors against their saved delta references', () => {
    const text = event('part', 'assistant-text', { text: 'whole part', partId: 'p' });
    const textRef = { eventUuid: 'part', anchorUuid: 'part', type: 'assistant-text' as const, partId: 'p', start: 0, end: 10 };
    const at = (r: any) => restorePortableHistory([old, text, summary('sum', r, ref(old), [old, text])]);
    expect((at(textRef)?.messages[1].content as any)[0].text).toBe('whole part');
    expect(at({ ...textRef, eventUuid: 'lost-delta' })).toBeNull();
    expect(at({ ...textRef, end: 4 })).toBeNull();
    expect(at({ ...textRef, partId: 'other' })).toBeNull();
    const retired = event('retired', 'assistant-text', { text: 'past', partId: 'old', deltaReferences: [{ eventUuid: 'retired', start: 0, end: 2 }, { eventUuid: 'retired-last', start: 2, end: 4 }] });
    const terminal = { eventUuid: 'retired-last', anchorUuid: 'retired', type: 'assistant-text' as const, partId: 'old', start: 2, end: 4 };
    const through = (c: any) => restorePortableHistory([retired, tail, summary('sum', ref(tail), c, [retired, tail])]);
    expect(contents(through(terminal))).toEqual([SUMMARY, 'retained']);
    expect(through({ ...terminal, eventUuid: 'made-up' })).toBeNull();
    expect(through({ ...terminal, start: 1 })).toBeNull();
  });

  it('keeps the summary when the retained part needs a repair, citing no invented event', () => {
    const use = event('use', 'tool-use', { toolUseId: 'c', toolName: 'Read', toolInput: {} });
    const good = event('good', 'tool-result', { toolUseId: 'c', toolName: 'Read', toolResult: 'good output', isError: false });
    const orphan = event('orphan', 'tool-result', { toolUseId: 'lost', toolName: 'Read', toolResult: 'orphan output', isError: false });
    const events = [old, use, summary('sum', ref(use), ref(old), [old, use])];
    const before = structuredClone(events);
    const restored = restorePortableHistory(events);
    expect(restored?.messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool']);
    expect((restored?.messages[2].content as any[])[0]).toMatchObject({ toolCallId: 'c', output: { value: expect.stringMatching(/completion unknown/) } });
    expect(restored?.origins).toEqual([['sum'], ['use'], null]);
    expect(restored?.eventUuids).toEqual(['sum', 'use']);
    const session = new HarnessSession(makeOpts({}), async () => scriptedModel([]) as any);
    session.seedHistory(restored!.messages, { restoreMode: 'reconstructed', eventUuids: restored!.eventUuids, messageOrigins: restored!.origins, transformation: { kind: 'summary', summaryEventUuid: 'sum' } });
    // WHY: the repaired result was never saved, so no NEW cut may point at or past it.
    for (const cut of [0, 1, 2]) expect((session as any).modelHistory.firstEventForCut(cut)).toBeNull();
    expect(events).toEqual(before);
    const source = [old, use, good, orphan];
    const mixed = restorePortableHistory([...source, summary('sum', ref(use), ref(old), source)]);
    expect(JSON.stringify(mixed?.messages)).toContain('good output');
    expect(JSON.stringify(mixed?.messages)).not.toContain('orphan output');
    expect(mixed?.origins).toEqual([['sum'], ['use'], null]);
  });
});
