import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs'; import * as path from 'path'; import * as os from 'os'; import * as crypto from 'crypto';
import { createOpenAI } from '@ai-sdk/openai';
import { wrapLanguageModel } from 'ai';
import { NativeHome } from '../src/main/native-home';
import { SessionStore } from '../src/main/harness/session-store';
import { NativeSessionHost } from '../src/main/harness/native-session-host';
import { compactionSourceDigest } from '../src/main/harness/compaction-record';
import { AcceptedHistoryStore, type AcceptedHistoryStoreHooks } from '../src/main/harness/accepted-history-store';
import { SpecialistCatalog } from '../src/main/harness/specialists/catalog';
import { resolveSpecialist } from '../src/main/harness/specialists/registry';
import { bindOpenAIContinuationModel } from '../src/main/harness/openai-continuation';
import { chatGptMiddleware } from '../src/main/providers/chatgpt-model';
import { completed, richToolStep, silentReasoningStep, sse, textStep } from './helpers/responses-fakes';
import { pngHeader } from './helpers/image-fixtures';
import { imageNote } from '../src/main/harness/image-support';
// A believable summary: the app refuses junk ones (compaction.ts isJunkSummary). Starts with the words the assertions below look for.
// A believable summary: junk ones are refused and one without the template's headings is asked for again
// (compaction.ts). Starts with the words the assertions look for.
const SUMMARY_TEXT = '## Objective\nCompressed history. ' + 'The user and assistant agreed what to do next. '.repeat(2);
const TINY_SUMMARY_TEXT = '## Objective\nSafe memory.';

/** The identity string the registry would build for a signed-in ChatGPT account
 *  (`provider\0model\0sha256(accountId)\0credentialEpoch`) — the host never
 *  builds it itself, it asks `continuationIdentityFor`. */
const BINDING = { providerId: 'chatgpt', modelId: 'gpt-test' } as const;
const NO_CONTEXT = async () => ({ contextLength: null, totalSlots: null });
/** The shape ProviderRegistry.continuationIdentity builds for ChatGPT, so a
 *  model swap really does change the identity the way production's would. */
const identityFor = (epoch = 'epoch-1') => (binding: { modelId: string }) =>
  `chatgpt\u0000${binding.modelId}\u0000acct-hash\u0000${epoch}`;

interface Deferred { promise: Promise<void>; resolve: () => void }
function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

type Fetch = typeof fetch;

/** Records every outgoing request body and answers with the next scripted SSE
 *  reply. The bodies ARE the assertion surface: they are what the real
 *  `@ai-sdk/openai` responses provider put on the wire. */
function scriptedFetch(bodies: any[], replies: unknown[][]): Fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    const next = replies.shift();
    if (!next) throw new Error(`scriptedFetch ran out of replies at request ${bodies.length}`);
    return sse(next);
  }) as Fetch;
}

interface HostFixture {
  host: NativeSessionHost;
  sessionStore: SessionStore;
  acceptedHistory: AcceptedHistoryStore;
}

/** A host wired exactly as ipc-handlers wires the real one, except that the
 *  model factory is the REAL Responses provider over an injected fake fetch. */
function makeHost(o: {
  home: string; userData: string; fetchImpl: Fetch;
  identity?: (binding: { modelId: string }) => string; hooks?: AcceptedHistoryStoreHooks;
  contextAndSlots?: () => Promise<{ contextLength: number | null; totalSlots: number | null }>;
  vision?: boolean;
  sessionStore?: SessionStore; acceptedHistory?: AcceptedHistoryStore;
  withoutContinuation?: boolean;
}): HostFixture {
  const nativeHome = new NativeHome(o.home);
  const sessionStore = o.sessionStore ?? new SessionStore(nativeHome);
  const acceptedHistory = o.acceptedHistory ?? new AcceptedHistoryStore(o.userData, o.hooks);
  const identity = o.identity ?? identityFor();
  // The binding the host hands the factory is the session's CURRENT one, so the
  // owner identity moves with a model swap exactly as production's does.
  const factory = async (binding: { modelId: string }) => {
    const provider = createOpenAI({ apiKey: 'fake', baseURL: 'https://fake.invalid/v1', fetch: o.fetchImpl });
    const model = wrapLanguageModel({ model: provider.responses('gpt-test'), middleware: chatGptMiddleware('session') });
    return bindOpenAIContinuationModel(model, () => identity(binding)) as any;
  };
  const host = new NativeSessionHost(
    sessionStore, factory as any, o.contextAndSlots ?? NO_CONTEXT, async () => null, async () => (o.vision == null ? null : { vision: o.vision }),
    undefined, undefined, undefined, undefined, undefined, undefined, nativeHome,
    new SpecialistCatalog({ claudeUserDir: null }), () => null,
    o.withoutContinuation ? undefined : { acceptedHistory, continuationIdentityFor: identity as any },
  );
  return { host, sessionStore, acceptedHistory };
}

/** Record every publish VERDICT the store returns — the fencing decision itself,
 *  not a proxy for it. */
function recordPublishes(store: AcceptedHistoryStore): string[] {
  const outcomes: string[] = [];
  const original = store.publish.bind(store);
  (store as any).publish = async (proposal: any) => {
    const result = await original(proposal);
    outcomes.push(result.ok ? 'ok' : result.reason);
    return result;
  };
  return outcomes;
}

/** Park the FIRST reference flush until the returned gate is released, so a
 *  publication can be caught mid-flight without a sleep. */
function gateFirstFlush(store: SessionStore): { entered: Deferred; release: Deferred } {
  const entered = deferred(); const release = deferred();
  const original = store.flushReferences.bind(store);
  let first = true;
  (store as any).flushReferences = async (sessionId: string, uuids: string[]) => {
    if (first) { first = false; entered.resolve(); await release.promise; }
    return original(sessionId, uuids);
  };
  return { entered, release };
}

function waitForTurnComplete(host: NativeSessionHost, n = 1): Promise<void> {
  return new Promise((resolve) => {
    let count = 0;
    const onEvent = (e: any) => {
      if (e.type !== 'turn-complete') return;
      count += 1;
      if (count >= n) { host.off('transcript-event', onEvent); resolve(); }
    };
    host.on('transcript-event', onEvent);
  });
}

/** Send one message and wait until the turn AND its publication have settled. */
async function turn(host: NativeSessionHost, sessionId: string, text: string): Promise<void> {
  const done = waitForTurnComplete(host);
  host.send(sessionId, text);
  await done;
  // turn-complete is emitted before runTurns unwinds; wait on the host's own
  // idle state rather than guessing, so a following /compact is never refused.
  await vi.waitFor(() => expect(host.isIdle(sessionId)).toBe(true));
  await host.drain(sessionId);
}

/** The continuation-bearing items of a request body: everything the provider
 *  replays from earlier steps, in wire order. */
function continuationItems(body: any): any[] {
  return body.input.filter((item: any) =>
    item.type === 'reasoning' || item.type === 'function_call'
    || item.type === 'function_call_output' || item.role === 'assistant');
}

describe('reopening a chat restores what the model saw', () => {
  let home: string; let userData: string; let cwd: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-cont-home-'));
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-cont-ud-'));
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-cont-cwd-'));
    fs.writeFileSync(path.join(cwd, 'a.txt'), 'alpha\n');
    fs.writeFileSync(path.join(cwd, 'b.txt'), 'beta\n');
  });
  afterEach(() => {
    for (const dir of [home, userData, cwd]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });

  /** One turn's worth of replies: encrypted reasoning + two parallel Read calls,
   *  then the follow-up step that ends the turn. */
  const richTurn = () => [richToolStep(path.join(cwd, 'a.txt'), path.join(cwd, 'b.txt')), textStep('msg-step-2', 'done')];
  const carriesCiphertext = (body: any) => JSON.stringify(body.input).includes('CIPHERTEXT');

  /** Create a session and run one rich turn in a first "app run". */
  async function firstRun(sessionId: string, extra: Partial<Parameters<typeof makeHost>[0]> = {}): Promise<HostFixture> {
    const fx = makeHost({ home, userData, fetchImpl: scriptedFetch([], richTurn()), ...extra });
    await fx.host.create({ sessionId, cwd, binding: BINDING });
    await turn(fx.host, sessionId, 'inspect both');
    return fx;
  }

  /** Reopen in a fresh host over the same roots and send one more message;
   *  returns that message's request body — what the model actually receives. */
  async function reopenAndSend(sessionId: string, extra: Partial<Parameters<typeof makeHost>[0]> & { bindingOverride?: any } = {}): Promise<{ body: any; fx: HostFixture }> {
    const bodies: any[] = [];
    const { bindingOverride, ...hostOpts } = extra;
    const fx = makeHost({ home, userData, fetchImpl: scriptedFetch(bodies, [textStep('msg-next', 'later')]), ...hostOpts });
    expect(await fx.host.resume(sessionId, cwd, bindingOverride)).toBe(true);
    await turn(fx.host, sessionId, 'again');
    await fx.host.destroyAll();
    return { body: bodies[0], fx };
  }

  it('reopening a closed session puts the same reasoning ciphertext, item ids and phases on the wire as an uninterrupted one', async () => {
    const fileA = path.join(cwd, 'a.txt'); const fileB = path.join(cwd, 'b.txt');
    const script = () => [richToolStep(fileA, fileB), textStep('msg-step-2', 'done'), textStep('msg-step-3', 'later')];
    const liveBodies: any[] = [];
    const live = makeHost({ home, userData, fetchImpl: scriptedFetch(liveBodies, script()) });
    await live.host.create({ sessionId: 'live', cwd, binding: BINDING });
    await turn(live.host, 'live', 'inspect both'); await turn(live.host, 'live', 'again');
    await live.host.destroyAll();

    const first = makeHost({ home, userData, fetchImpl: scriptedFetch([], script().slice(0, 2)) });
    await first.host.create({ sessionId: 'reopened', cwd, binding: BINDING });
    await turn(first.host, 'reopened', 'inspect both');
    await first.host.destroy('reopened');
    const { body } = await reopenAndSend('reopened');

    expect(continuationItems(body)).toEqual(continuationItems(liveBodies[2]));
    const reasoning = body.input.filter((i: any) => i.type === 'reasoning');
    expect(reasoning).toHaveLength(1);
    expect(reasoning[0]).toMatchObject({ id: 'rs-1', encrypted_content: 'CIPHERTEXT'.repeat(10_000) });
    expect(body.input.filter((i: any) => i.role === 'assistant').map((i: any) => `${i.id}:${i.phase}`))
      .toEqual(['msg-commentary:commentary', 'msg-final:final_answer', 'msg-step-2:final_answer']);
  });

  it.each([[false, false], [false, true], [true, true]])('a portable compaction record restores (sidecar off=%s, model switched=%s) without the retired text, once', async (withoutContinuation, switched) => {
    const id = `portable-${withoutContinuation}-${switched}`;
    const first = makeHost({ home, userData, withoutContinuation, fetchImpl: scriptedFetch([], []) });
    await first.host.create({ sessionId: id, cwd, binding: BINDING });
    const event = (uuid: string, type: any, data: any) => ({ uuid, sessionId: id, timestamp: 1, type, data });
    const old = event('old', 'user-message', { text: 'SECRET-retired' }), tail = event('tail', 'user-message', { text: 'tail-only' });
    const ref = (e: any) => ({ eventUuid: e.uuid, anchorUuid: e.uuid, type: e.type, start: 0, end: JSON.stringify(e.data).length });
    const record = { v: 1, generation: 1, sourceRevision: 2, resumeFrom: ref(tail), coveredThrough: ref(old) };
    for (const e of [old, tail, event('sum', 'compact-summary', { summary: 'safe memory', compactionRecord: { ...record, sourceDigest: compactionSourceDigest([old, tail], 'safe memory', record) } })]) await first.sessionStore.append(cwd, e);
    await first.host.destroyAll();
    const { body } = await reopenAndSend(id, { withoutContinuation, ...(switched ? { bindingOverride: { providerId: 'chatgpt', modelId: 'another-model' } } : {}) });
    const input = JSON.stringify(body.input);
    expect(input).toContain('safe memory'); expect(input).toContain('tail-only'); expect(input).not.toContain('SECRET-retired');
    expect(input.match(/tail-only/g)).toHaveLength(1);
    if (!withoutContinuation) {
      const manifest = fs.readFileSync(first.acceptedHistory.manifestPath(id), 'utf8');   // the private file holds references, never the text
      expect(manifest).not.toContain('tail-only'); expect(manifest).not.toContain('SECRET-retired');
    }
  });

  // Every way the private checkpoint can be unusable: reopen must rebuild from the visible transcript, never replay it or lose a message.
  const spoil: Array<[string, (fx: HostFixture, id: string) => void, Partial<Parameters<typeof makeHost>[0]> & { reopen?: any }]> = [
    ['it is malformed', (fx, id) => fs.writeFileSync(fx.acceptedHistory.manifestPath(id), '{ not json'), {}],
    ['the account credentials changed', () => {}, { reopen: { identity: identityFor('epoch-2') } }],
    ['the transcript advanced after it was written', (fx, id) => fs.appendFileSync(fx.sessionStore.transcriptPath(id, cwd),
      JSON.stringify({ type: 'user-message', uuid: 'stray', sessionId: id, timestamp: 1, data: { text: 'from another process' } }) + '\n'), {}],
    ['it holds an unanswered tool call', (fx, id) => {
      const p = fx.acceptedHistory.manifestPath(id); const m = JSON.parse(fs.readFileSync(p, 'utf8'));
      m.messages = m.messages.filter((x: any) => x.role !== 'tool'); fs.writeFileSync(p, JSON.stringify(m));
    }, {}],
  ];
  it.each(spoil)('an unusable checkpoint (%s) is rebuilt from the visible transcript', async (_why, mutate, opts) => {
    const id = 'spoiled'; const fx = await firstRun(id);
    await fx.host.destroy(id);
    expect(fs.existsSync(fx.acceptedHistory.manifestPath(id))).toBe(true);   // there IS one to refuse
    mutate(fx, id);
    const { body } = await reopenAndSend(id, opts.reopen ?? {});
    expect(carriesCiphertext(body)).toBe(false);
    const wire = JSON.stringify(body.input);
    expect(wire).toContain('inspect both'); expect(wire).toContain('function_call_output');   // every call is answered on the wire
  });

  it('a crash between the transcript flush and the manifest write, and a session with no sidecar, both rebuild; the next publication makes it durable', async () => {
    let writes = 0;   // beforeRename fires for the fence first, then the manifest: failing the SECOND is "transcript safe, sidecar not"
    const crashed = await firstRun('crash-b', { hooks: { beforeRename: () => { if (++writes >= 2) throw new Error('power cut'); } } });
    await crashed.host.destroy('crash-b');
    expect(fs.existsSync(crashed.acceptedHistory.manifestPath('crash-b'))).toBe(false);
    expect(fs.readdirSync(path.join(userData, 'private-continuation')).some((f) => f.endsWith('.eligibility.json'))).toBe(true);
    const c = await reopenAndSend('crash-b');
    expect(carriesCiphertext(c.body)).toBe(false); expect(JSON.stringify(c.body.input)).toContain('inspect both');

    const plain = await firstRun('no-sidecar', { withoutContinuation: true });
    await plain.host.destroy('no-sidecar');
    expect(fs.existsSync(plain.acceptedHistory.manifestPath('no-sidecar'))).toBe(false);
    const second = await reopenAndSend('no-sidecar');
    expect(carriesCiphertext(second.body)).toBe(false);
    expect(fs.existsSync(second.fx.acceptedHistory.manifestPath('no-sidecar'))).toBe(true);
    const third = await reopenAndSend('no-sidecar');
    expect(JSON.stringify(third.body.input)).toContain('msg-next');
  });

  it('an orphaned sidecar is cleaned at startup; a host without the continuation options publishes nothing and resumes as before', async () => {
    const fx = await firstRun('orphan'); await fx.host.destroy('orphan');
    const manifest = fx.acceptedHistory.manifestPath('orphan'); expect(fs.existsSync(manifest)).toBe(true);
    fs.rmSync(fx.sessionStore.transcriptPath('orphan', cwd));
    await new AcceptedHistoryStore(userData).cleanupOrphans();
    expect(fs.existsSync(manifest)).toBe(false);

    const ud2 = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-cont-ud2-'));
    try {
      const p = makeHost({ home, userData: ud2, fetchImpl: scriptedFetch([], richTurn()), withoutContinuation: true });
      await p.host.create({ sessionId: 'plain', cwd, binding: BINDING }); await turn(p.host, 'plain', 'inspect both'); await p.host.destroy('plain');
      expect(fs.readdirSync(ud2)).toEqual([]);   // not even a private directory
      const { body } = await reopenAndSend('plain', { withoutContinuation: true, userData: ud2 });
      expect(carriesCiphertext(body)).toBe(false); expect(JSON.stringify(body.input)).toContain('inspect both');
    } finally { fs.rmSync(ud2, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); }
  });

  it.each(['clear', 'swap'] as const)('a publication still in flight when the chat is cleared or its model swapped (%s) is fenced; reopening reflects the new state', async (action) => {
    const fx = makeHost({ home, userData, fetchImpl: scriptedFetch([], richTurn()) });
    const outcomes = recordPublishes(fx.acceptedHistory); const gate = gateFirstFlush(fx.sessionStore);
    await fx.host.create({ sessionId: 'late', cwd, binding: BINDING });
    const done = waitForTurnComplete(fx.host); fx.host.send('late', 'inspect both'); await done;
    await gate.entered.promise; await vi.waitFor(() => expect(fx.host.isIdle('late')).toBe(true));
    if (action === 'clear') expect(fx.host.clear('late')).toEqual({ ok: true });
    else expect(await fx.host.setBinding('late', { providerId: 'chatgpt', modelId: 'gpt-other' })).toBe(true);
    gate.release.resolve(); await fx.host.drain('late');
    expect(outcomes).toEqual(['stale-generation', 'ok']);
    if (action === 'clear') {
      const manifest = JSON.parse(fs.readFileSync(fx.acceptedHistory.manifestPath('late'), 'utf8'));
      expect(manifest.messages).toEqual([]); expect(manifest.eventUuids).toEqual([]);
    }
    await fx.host.destroy('late');
    const { body } = await reopenAndSend('late', action === 'swap' ? { bindingOverride: { providerId: 'chatgpt', modelId: 'gpt-other' } } : {});
    expect(carriesCiphertext(body)).toBe(false);
    if (action === 'clear') expect(JSON.stringify(body.input)).not.toContain('inspect both'); else expect(JSON.stringify(body.input)).toContain('inspect both');
  });

  it('an abandoned retry stays visible but never returns to the wire; a silent reasoning item still publishes and returns', async () => {
    const reasoningOnly = (id: string) => [
      { type: 'response.created', response: { id: `resp-${id}`, model: 'gpt-test', created_at: 1 } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id, encrypted_content: `cipher-${id}` } },
      { type: 'response.reasoning_summary_part.added', item_id: id, output_index: 0, summary_index: 0 },
      { type: 'response.reasoning_summary_text.delta', item_id: id, output_index: 0, summary_index: 0, delta: 'abandoned reasoning' },
      { type: 'response.reasoning_summary_part.done', item_id: id, output_index: 0, summary_index: 0 },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id, encrypted_content: `cipher-${id}` } },
      { type: 'response.completed', response: { id: 'resp', status: 'completed', usage: { input_tokens: 20, output_tokens: 8, total_tokens: 28, output_tokens_details: { reasoning_tokens: 2 } } } },
    ];
    const fx = makeHost({ home, userData, fetchImpl: scriptedFetch([], [reasoningOnly('empty-1'), textStep('kept', 'the real answer')]) });
    await fx.host.create({ sessionId: 'abandoned', cwd, binding: BINDING }); await turn(fx.host, 'abandoned', 'go');
    expect(JSON.stringify((await fx.host.getHistoryAsync('abandoned')))).toContain('abandoned reasoning');
    await fx.host.destroy('abandoned');
    const a = JSON.stringify((await reopenAndSend('abandoned')).body.input);
    expect(a).toContain('the real answer'); expect(a).not.toContain('abandoned reasoning'); expect(a).not.toContain('cipher-empty-1');

    const s = makeHost({ home, userData, fetchImpl: scriptedFetch([], [silentReasoningStep('msg-silent', 'answered', 'SILENT-CIPHERTEXT')]) });
    const outcomes = recordPublishes(s.acceptedHistory);
    await s.host.create({ sessionId: 'silent', cwd, binding: BINDING }); await turn(s.host, 'silent', 'quick one');
    expect(outcomes).toEqual(['ok']);
    await s.host.destroy('silent');
    const { body } = await reopenAndSend('silent');
    expect(body.input.filter((i: any) => i.type === 'reasoning')).toMatchObject([{ id: 'rs-silent', encrypted_content: 'SILENT-CIPHERTEXT' }]);
    expect(JSON.stringify(body.input)).toContain('answered');
  });

  it.each([['without a private sidecar', true, () => [textStep('one', 'first answer'), textStep('two', 'second answer'), textStep('three', 'third answer')]],
    ['with a pre-reopen turn left in the tail', false, () => [textStep('one', 'first answer'), textStep('two', 'second answer'), textStep('three', 'third answer')]],
    ['after a private reasoning turn', false, () => [...richTurn(), textStep('two', 'second answer'), textStep('three', 'third answer')]]] as const)(
    'a reopened chat compacts durably %s', async (_name, withoutContinuation, replies) => {
      const id = 'reopen-compact';
      const first = makeHost({ home, userData, withoutContinuation, fetchImpl: scriptedFetch([], replies()) });
      await first.host.create({ sessionId: id, cwd, binding: BINDING });
      for (const text of ['first', 'second', 'third']) await turn(first.host, id, text);
      await first.host.destroyAll();
      const second = makeHost({ home, userData, withoutContinuation, fetchImpl: scriptedFetch([], [textStep('sum', SUMMARY_TEXT)]) });
      expect(await second.host.resume(id, cwd)).toBe(true);
      expect(await second.host.compact(id)).toEqual({ ok: true });
      await second.host.drain(id);
      expect(second.sessionStore.readEvents(id, cwd).filter((e) => e.type === 'compact-summary' && e.data.compactionRecord?.v === 1)).toHaveLength(1);
      await second.host.destroyAll();
    });

  it('a repeated message after compaction never cites its retired identical predecessor; a summary restores as the receipt plus the retained suffix', async () => {
    const r = makeHost({ home, userData, fetchImpl: scriptedFetch([], [textStep('one', 'first answer'), textStep('two', 'second answer'), textStep('sum', TINY_SUMMARY_TEXT)]) });
    await r.host.create({ sessionId: 'repeat-cut', cwd, binding: BINDING });
    for (const text of ['repeat', 'repeat']) await turn(r.host, 'repeat-cut', text);
    expect(await r.host.compact('repeat-cut')).toEqual({ ok: true }); await r.host.drain('repeat-cut');
    const repeated = r.sessionStore.readEvents('repeat-cut', cwd).filter((e) => e.type === 'user-message' && e.data.text === 'repeat').map((e) => e.uuid);
    expect(repeated).toHaveLength(2);
    const rm = JSON.parse(fs.readFileSync(r.acceptedHistory.manifestPath('repeat-cut'), 'utf8'));
    expect(rm.eventUuids).not.toContain(repeated[0]); expect(rm.eventUuids).toContain(repeated[1]);
    const matched = rm.messages.filter((m: any) => m.role === 'user' && m.content.kind === 'event' && m.content.field === 'user-text').map((m: any) => m.content.uuid);
    expect(matched).toContain(repeated[1]); expect(matched).not.toContain(repeated[0]);
    await r.host.destroyAll();

    const fx = makeHost({ home, userData, fetchImpl: scriptedFetch([], [...richTurn(), textStep('turn-2', 'second answer'), textStep('turn-3', 'third answer'), textStep('sum', SUMMARY_TEXT)]) });
    await fx.host.create({ sessionId: 'summarised', cwd, binding: BINDING });
    for (const text of ['inspect both', 'and then?', 'and after that?']) await turn(fx.host, 'summarised', text);
    expect(await fx.host.compact('summarised')).toEqual({ ok: true }); await fx.host.drain('summarised');
    const raw = fs.readFileSync(fx.acceptedHistory.manifestPath('summarised'), 'utf8'); const manifest = JSON.parse(raw);
    expect(manifest.transformation).toEqual({ kind: 'summary', summaryEventUuid: expect.any(String) });
    expect(manifest.messages[0].content).toEqual({ kind: 'event', field: 'summary-text', uuid: expect.any(String) });
    expect(raw).not.toContain('Compressed history.');   // the summary lives in the transcript, never copied here
    await fx.host.destroy('summarised');
    const wire = JSON.stringify((await reopenAndSend('summarised')).body.input);
    expect(wire).toContain('Compressed history.'); expect(wire).toContain('third answer'); expect(wire).not.toContain('both files');
  });

  it('compaction waits for the portable record to be saved before announcing or accepting the next message; a failed save keeps full history; Stop cancels; close waits; a failed snapshot does not undo it', async () => {
    const bodies: any[] = [];
    const fx = makeHost({ home, userData, fetchImpl: scriptedFetch(bodies, [textStep('one', 'first answer'), textStep('two', 'second answer'), textStep('three', 'third answer'), textStep('sum', SUMMARY_TEXT), textStep('four', 'fourth answer')]) });
    await fx.host.create({ sessionId: 'gate-commit', cwd, binding: BINDING });
    for (const text of ['first', 'second', 'third']) await turn(fx.host, 'gate-commit', text);
    const entered = deferred(); const release = deferred(); const original = fx.sessionStore.append.bind(fx.sessionStore);
    (fx.sessionStore as any).append = async (dir: string, event: any) => { if (event.type === 'compact-summary') { entered.resolve(); await release.promise; } return original(dir, event); };
    const events: any[] = []; fx.host.on('transcript-event', (e: any) => events.push(e));
    const compact = fx.host.compact('gate-commit'); await entered.promise;
    expect(events.filter((e) => e.type === 'compact-summary')).toHaveLength(0);
    expect(fx.host.send('gate-commit', 'fourth').status).toBe('failed'); expect(bodies).toHaveLength(4);   // the summary call, but no next request
    release.resolve(); expect(await compact).toEqual({ ok: true }); await fx.host.drain('gate-commit');
    expect(events.filter((e) => e.type === 'compact-summary')).toHaveLength(1);
    const lines = fs.readFileSync(fx.sessionStore.transcriptPath('gate-commit', cwd), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(lines.filter((l) => l.type === 'compact-summary')).toHaveLength(1);   // raw lines, not readEvents' dedup
    const record = fx.sessionStore.readEvents('gate-commit', cwd).filter((e) => e.type === 'compact-summary');
    expect(record[0].data.compactionRecord).toMatchObject({ v: 1, sourceRevision: expect.any(Number), generation: expect.any(Number), resumeFrom: { eventUuid: expect.any(String) }, coveredThrough: { eventUuid: expect.any(String) } });
    const portable = record[0].data.compactionRecord!;
    expect(await fx.sessionStore.flushReferences('gate-commit', [portable.resumeFrom.eventUuid, portable.coveredThrough.eventUuid])).toEqual({ ok: true, references: [portable.resumeFrom, portable.coveredThrough] });
    await turn(fx.host, 'gate-commit', 'fourth'); expect(bodies).toHaveLength(5);
    await fx.host.destroyAll();

    const rej = makeHost({ home, userData, fetchImpl: scriptedFetch([], [textStep('one', 'first answer'), textStep('two', 'second answer'), textStep('three', 'third answer'), textStep('sum', SUMMARY_TEXT), textStep('four', 'fourth answer')]) });
    await rej.host.create({ sessionId: 'reject-commit', cwd, binding: BINDING });
    for (const text of ['first', 'second', 'third']) await turn(rej.host, 'reject-commit', text);
    const real = rej.sessionStore.append.bind(rej.sessionStore);
    (rej.sessionStore as any).append = async (dir: string, event: any) => { if (event.type === 'compact-summary') throw new Error('injected append failure'); return real(dir, event); };
    const seen: any[] = []; rej.host.on('transcript-event', (e: any) => seen.push(e));
    expect((await rej.host.compact('reject-commit')).ok).toBe(false);
    expect(seen.filter((e) => e.type === 'compact-summary')).toHaveLength(0);
    await rej.host.drain('reject-commit');
    expect((rej.host as any).live.get('reject-commit').handoffPersistenceFailed).toBe(true);
    await turn(rej.host, 'reject-commit', 'fourth');   // later appends still work
    expect(JSON.stringify(rej.sessionStore.readEvents('reject-commit', cwd))).toContain('fourth answer');
    expect(JSON.stringify((rej.host as any).live.get('reject-commit').session.acceptedHistory().messages)).toContain('first answer');
    await rej.host.destroyAll();

    const race = makeHost({ home, userData, fetchImpl: scriptedFetch([], [textStep('one', 'first answer'), textStep('two', 'second answer'), textStep('three', 'third answer'), textStep('sum-1', SUMMARY_TEXT.replace('Compressed history.', 'First summary. Compressed history.')), textStep('sum-2', SUMMARY_TEXT.replace('Compressed history.', 'Second summary. Compressed history.'))]) });
    await race.host.create({ sessionId: 'race-commit', cwd, binding: BINDING });
    for (const text of ['first', 'second', 'third']) await turn(race.host, 'race-commit', text);
    const gate = gateFirstFlush(race.sessionStore); const canceled = race.host.compact('race-commit');
    await gate.entered.promise; race.host.interrupt('race-commit'); gate.release.resolve();
    expect((await canceled).ok).toBe(false); await race.host.drain('race-commit');
    expect(race.sessionStore.readEvents('race-commit', cwd).filter((e) => e.type === 'compact-summary')).toHaveLength(0);
    expect((race.host as any).live.get('race-commit').handoffPersistenceFailed).toBeFalsy();
    const e2 = deferred(); const r2 = deferred(); const orig = race.sessionStore.append.bind(race.sessionStore);
    (race.sessionStore as any).append = async (dir: string, event: any) => { if (event.type === 'compact-summary') { e2.resolve(); await r2.promise; } return orig(dir, event); };
    const compact2 = race.host.compact('race-commit'); await e2.promise;
    const destroyed = race.host.destroy('race-commit'); r2.resolve();
    expect(await compact2).toEqual({ ok: true }); await destroyed;
    expect(race.sessionStore.readEvents('race-commit', cwd).filter((e) => e.type === 'compact-summary')).toHaveLength(1);

    const snap = makeHost({ home, userData, fetchImpl: scriptedFetch([], [textStep('one', 'first answer'), textStep('two', 'second answer'), textStep('three', 'third answer'), textStep('sum', SUMMARY_TEXT)]) });
    await snap.host.create({ sessionId: 'snapshot-fail', cwd, binding: BINDING });
    for (const text of ['first', 'second', 'third']) await turn(snap.host, 'snapshot-fail', text);
    (snap.acceptedHistory as any).publish = async () => { throw new Error('snapshot failed'); };
    expect(await snap.host.compact('snapshot-fail')).toEqual({ ok: true }); await snap.host.drain('snapshot-fail');
    expect(snap.sessionStore.readEvents('snapshot-fail', cwd).filter((e) => e.type === 'compact-summary')).toHaveLength(1);
    await snap.host.destroyAll();
  });

  it('a rule injected only into history, and a spliced background report, come back on reopen from the transcript', async () => {
    const sub = path.join(cwd, 'sub'); fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, 'a.txt'), 'alpha\n'); fs.writeFileSync(path.join(sub, 'b.txt'), 'beta\n'); fs.writeFileSync(path.join(sub, 'AGENTS.md'), 'Always mention the raven.');
    const fx = makeHost({ home, userData, fetchImpl: scriptedFetch([], [richToolStep(path.join(sub, 'a.txt'), path.join(sub, 'b.txt')), textStep('msg-step-2', 'done')]) });
    await fx.host.create({ sessionId: 'injected', cwd, binding: BINDING }); await turn(fx.host, 'injected', 'inspect both');
    expect(JSON.stringify((await fx.host.getHistoryAsync('injected')))).not.toContain('Always mention the raven.');
    await fx.host.destroy('injected');
    expect(JSON.stringify((await reopenAndSend('injected')).body.input)).toContain('Always mention the raven.');

    const REPORT = `[Background specialist] Nadia finished: ${'the answer is 42. '.repeat(40)}`;
    const sp = makeHost({ home, userData, fetchImpl: scriptedFetch([], [...richTurn(), textStep('msg-step-3', 'noted')]) });
    await sp.host.create({ sessionId: 'spliced', cwd, binding: BINDING }); await turn(sp.host, 'spliced', 'inspect both');
    await (sp.host as any).live.get('spliced').session.spliceNotice(REPORT, undefined);
    await turn(sp.host, 'spliced', 'thanks'); await sp.host.destroy('spliced');
    const manifest = fs.readFileSync(sp.acceptedHistory.manifestPath('spliced'), 'utf8');
    expect(manifest).not.toContain('the answer is 42.');   // referenced from the transcript, not copied
    expect(JSON.parse(manifest).messages.some((m: any) => m.content?.kind === 'literal')).toBe(false);
    const { body } = await reopenAndSend('spliced');
    expect(JSON.stringify(body.input)).toContain('the answer is 42.'); expect(carriesCiphertext(body)).toBe(true);
  });

  it('an oversized replacement leaves the older checkpoint ineligible; an unfit request errors rather than silently dropping history', async () => {
    const huge = 'Z'.repeat(17 * 1024 * 1024);
    const hugeStep = [
      { type: 'response.created', response: { id: 'resp-huge', model: 'gpt-test', created_at: 1 } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs-huge', encrypted_content: huge } },
      { type: 'response.reasoning_summary_part.added', item_id: 'rs-huge', output_index: 0, summary_index: 0 },
      { type: 'response.reasoning_summary_text.delta', item_id: 'rs-huge', output_index: 0, summary_index: 0, delta: 'a summary' },
      { type: 'response.reasoning_summary_part.done', item_id: 'rs-huge', output_index: 0, summary_index: 0 },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs-huge', encrypted_content: huge } },
      { type: 'response.output_item.added', output_index: 1, item: { type: 'message', id: 'msg-huge', role: 'assistant', phase: 'final_answer', content: [] } },
      { type: 'response.output_text.delta', item_id: 'msg-huge', output_index: 1, content_index: 0, delta: 'huge answer' },
      { type: 'response.output_item.done', output_index: 1, item: { type: 'message', id: 'msg-huge', role: 'assistant', phase: 'final_answer', status: 'completed', content: [] } },
      completed({ output_tokens_details: { reasoning_tokens: 7 } }),
    ];
    const fx = makeHost({ home, userData, fetchImpl: scriptedFetch([], [textStep('small', 'first answer'), hugeStep]) });
    const outcomes = recordPublishes(fx.acceptedHistory);
    await fx.host.create({ sessionId: 'oversized', cwd, binding: BINDING }); await turn(fx.host, 'oversized', 'one'); await turn(fx.host, 'oversized', 'two');
    expect(outcomes).toEqual(['ok', 'oversized']); await fx.host.destroy('oversized');
    expect(JSON.parse(fs.readFileSync(path.join(userData, 'private-continuation', 'oversized.eligibility.json'), 'utf8')).eligible).toBe(false);
    const { body } = await reopenAndSend('oversized');
    expect(body.input.filter((i: any) => i.type === 'reasoning')).toEqual([]);
    expect(JSON.stringify(body.input)).toContain('first answer'); expect(JSON.stringify(body.input)).toContain('huge answer');

    const first = makeHost({ home, userData, fetchImpl: scriptedFetch([], [textStep('long', 'L'.repeat(6_000))]), contextAndSlots: async () => ({ contextLength: 32_768, totalSlots: null }) });
    await first.host.create({ sessionId: 'fitted', cwd, binding: BINDING }); await turn(first.host, 'fitted', 'give me a long answer');
    const longUuid = (await first.host.getHistoryAsync('fitted'))!.find((e: any) => e.data?.text?.startsWith('LLL'))!.uuid;
    await first.host.destroy('fitted');
    const bodies: any[] = [];
    const small = makeHost({ home, userData, fetchImpl: scriptedFetch(bodies, []), contextAndSlots: async () => ({ contextLength: 300, totalSlots: null }) });
    expect(await small.host.resume('fitted', cwd)).toBe(true);
    const events: any[] = []; small.host.on('transcript-event', (e: any) => events.push(e));
    small.host.send('fitted', 'now a short one');
    await vi.waitFor(() => expect(events.some((e) => e.type === 'session-error')).toBe(true));
    await small.host.drain('fitted');
    expect(events.some((e) => e.type === 'turn-complete')).toBe(false); expect(bodies).toHaveLength(0);   // no truncated request was sent
    expect((await small.host.getHistoryAsync('fitted'))!.some((e: any) => e.uuid === longUuid)).toBe(true);
    expect(JSON.parse(fs.readFileSync(small.acceptedHistory.manifestPath('fitted'), 'utf8')).eventUuids).toContain(longUuid);
    await small.host.destroyAll();
  });

  it('an unchanged attachment restores its bytes; a changed one invalidates the whole checkpoint', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const shot = path.join(cwd, 'shot.png'); fs.writeFileSync(shot, png);
    const fx = makeHost({ home, userData, fetchImpl: scriptedFetch([], richTurn()), vision: true });
    await fx.host.create({ sessionId: 'pictured', cwd, binding: BINDING });
    const done = waitForTurnComplete(fx.host); fx.host.send('pictured', 'look at this', [shot]); await done;
    await vi.waitFor(() => expect(fx.host.isIdle('pictured')).toBe(true)); await fx.host.drain('pictured');
    const manifest = fs.readFileSync(fx.acceptedHistory.manifestPath('pictured'), 'utf8');
    expect(manifest).toContain(JSON.stringify(shot).slice(1, -1)); expect(manifest).not.toContain(png.toString('base64'));   // path, not bytes
    await fx.host.destroy('pictured');
    const restored = await reopenAndSend('pictured', { vision: true });
    expect(carriesCiphertext(restored.body)).toBe(true); expect(JSON.stringify(restored.body.input)).toContain(png.toString('base64'));
    fs.writeFileSync(shot, Buffer.concat([png, Buffer.from([0])]));
    const stale = await reopenAndSend('pictured', { vision: true });
    expect(carriesCiphertext(stale.body)).toBe(false); expect(JSON.stringify(stale.body.input)).toContain('look at this');
  });

  it('a helper keeps and restores its OWN continuation across a resume', async () => {
    const bodies: any[] = [];
    const fx = makeHost({ home, userData, fetchImpl: scriptedFetch(bodies, [...richTurn(), textStep('child-2', 'looked again')]) });
    await fx.host.create({ sessionId: 'parent', cwd, binding: BINDING });
    const first = fx.host.reserveSpecialist('parent', { writer: false }); expect(first.ok).toBe(true);
    const spawned = await fx.host.spawnSpecialist('parent', { specialist: resolveSpecialist('explorer')!, prompt: 'inspect both files', workDir: cwd, parentToolCallId: 'tc-1', token: (first as any).token, description: 'inspect both files' });
    await fx.host.drain(spawned.childId);
    expect(fs.existsSync(fx.acceptedHistory.manifestPath(spawned.childId))).toBe(true);
    const again = fx.host.reserveSpecialist('parent', { writer: false });
    const outcome = await fx.host.resumeSpecialist('parent', { childId: spawned.childId, prompt: 'anything new?', parentToolCallId: 'tc-2', reservation: (again as any).token });
    expect(outcome.status).toBe('ok'); expect(carriesCiphertext(bodies.at(-1))).toBe(true);
    await fx.host.destroyAll();
  });

  it('a failed manual summary preserves the accepted tool result across reopen', async () => {
    fs.writeFileSync(path.join(cwd, 'big.txt'), 'q'.repeat(6_000));
    const readBig = [
      { type: 'response.created', response: { id: 'resp-big', model: 'gpt-test', created_at: 1 } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc-big', call_id: 'call-big', name: 'Read', arguments: '' } },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc-big', call_id: 'call-big', name: 'Read', arguments: JSON.stringify({ file_path: path.join(cwd, 'big.txt') }), status: 'completed' } },
      completed(),
    ];
    const fx = makeHost({ home, userData, fetchImpl: scriptedFetch([], [readBig, textStep('after', 'read it'), textStep('turn-2', 'P'.repeat(2_000))]), contextAndSlots: async () => ({ contextLength: 32_768, totalSlots: null }) });
    await fx.host.create({ sessionId: 'pruned', cwd, binding: BINDING });
    await turn(fx.host, 'pruned', 'read the big file'); await turn(fx.host, 'pruned', 'and now?');
    await fx.host.compact('pruned'); await fx.host.drain('pruned');
    const manifest = JSON.parse(fs.readFileSync(fx.acceptedHistory.manifestPath('pruned'), 'utf8'));
    expect(manifest.transformation).not.toEqual({ kind: 'pruned' }); expect(JSON.stringify(manifest.messages)).not.toContain('"pruned":{"keepChars"');
    await fx.host.destroy('pruned');
    const { body } = await reopenAndSend('pruned');
    const output = body.input.find((i: any) => i.type === 'function_call_output');
    expect(output).toEqual(expect.objectContaining({ output: expect.any(String) }));
    expect((output.output.match(/q/g) ?? []).length).toBe(2_000);   // Read's own page, not a later compaction prune
  });

  it('closing between the last chunk and the turn boundary publishes nothing and still loses no visible text', async () => {
    let stop = () => {}; const replies = richTurn();
    const fetchImpl = (async () => {
      const next = replies.shift(); if (next) return sse(next);
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          const events = [
            { type: 'response.created', response: { id: 'resp-cut', model: 'gpt-test', created_at: 1 } },
            { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'cut', role: 'assistant', phase: 'final_answer', content: [] } },
            { type: 'response.output_text.delta', item_id: 'cut', output_index: 0, content_index: 0, delta: 'half an answer' },
          ];
          controller.enqueue(new TextEncoder().encode(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')));
          stop = () => { try { controller.close(); } catch { /* already gone */ } };
        },
        cancel() { stop = () => {}; },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }) as Fetch;
    const fx = makeHost({ home, userData, fetchImpl }); const outcomes = recordPublishes(fx.acceptedHistory);
    await fx.host.create({ sessionId: 'cut-off', cwd, binding: BINDING }); await turn(fx.host, 'cut-off', 'inspect both');
    const streaming = new Promise<void>((resolve) => { const on = (e: any) => { if (e.type === 'assistant-text') { fx.host.off('transcript-event', on); resolve(); } }; fx.host.on('transcript-event', on); });
    fx.host.send('cut-off', 'keep going'); await streaming;
    await fx.host.destroy('cut-off'); stop();
    expect(outcomes).toEqual(['ok']);   // destroy publishes nothing
    const { body } = await reopenAndSend('cut-off');
    expect(carriesCiphertext(body)).toBe(false);
    expect(JSON.stringify(body.input)).toContain('half an answer'); expect(JSON.stringify(body.input)).toContain('both files');
  });

  it('reopening after an oversized picture was collapsed keeps the repair, through the private checkpoint too', async () => {
    const first = makeHost({ home, userData, vision: true, fetchImpl: scriptedFetch([], [textStep('one', 'first answer')]) });
    await first.host.create({ sessionId: 'collapsed-reopen', cwd, binding: BINDING }); await turn(first.host, 'collapsed-reopen', 'hello'); await first.host.destroyAll();
    const huge = path.join(home, 'contact.png'); fs.writeFileSync(huge, pngHeader(2904, 17528));
    const stamp = (type: string, data: any) => JSON.stringify({ type, sessionId: 'collapsed-reopen', uuid: crypto.randomUUID(), timestamp: Date.now(), data });
    fs.appendFileSync(first.sessionStore.transcriptPath('collapsed-reopen', cwd), [
      stamp('user-message', { text: 'look' }), stamp('tool-use', { toolUseId: 'call_h', toolName: 'Read', toolInput: { file_path: huge } }),
      stamp('tool-result', { toolUseId: 'call_h', toolName: 'Read', toolResult: 'Read image', images: [huge] }), stamp('turn-complete', {}), '',
    ].join('\n'));
    const second = makeHost({ home, userData, vision: true, fetchImpl: scriptedFetch([], [textStep('two', 'second answer')]) });
    const secondLog = vi.spyOn((second.host as any).history, 'logContinuation');
    expect(await second.host.resume('collapsed-reopen', cwd)).toBe(true);
    expect(secondLog).toHaveBeenCalledWith('collapsed-reopen', 'transcript-advanced', 'restore');
    const note = imageNote({ kind: 'oversized', label: 'contact.png', width: 2904, height: 17528 });
    const resumed = (second.host as any).live.get('collapsed-reopen').session;
    expect(JSON.stringify(resumed.acceptedHistory().messages)).toContain(note); expect(JSON.stringify(resumed.acceptedHistory().messages)).not.toContain('"type":"file"');
    await turn(second.host, 'collapsed-reopen', 'and now'); await second.host.destroyAll();
    const third = makeHost({ home, userData, vision: true, fetchImpl: scriptedFetch([], []) });
    const thirdLog = vi.spyOn((third.host as any).history, 'logContinuation');
    expect(await third.host.resume('collapsed-reopen', cwd)).toBe(true);
    expect(thirdLog.mock.calls.filter((c: any[]) => c[2] === 'restore')).toEqual([]);
    const again = (third.host as any).live.get('collapsed-reopen').session;
    expect(JSON.stringify(again.acceptedHistory().messages)).toContain(note); expect(JSON.stringify(again.acceptedHistory().messages)).not.toContain('"type":"file"');
    await third.host.destroyAll();
  });
});
