// Summarising a long conversation so it fits the model's window: when to do it, which messages stay, what the
// summariser is shown, what comes back, and what is left alone when it goes wrong. The arithmetic and message
// shuffling run on their own; the rest runs through the real HarnessSession over a scripted model. Window gauge,
// /compact side effects, overflow retries and the watchdog timers are in harness-session-compaction.test.ts.
import { describe, it, expect } from 'vitest';
import type { ModelMessage } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import {
  contextBudget, planContextBudget, planCompaction, validateCompactionCandidate, selectCompactionCut, fitSummaryToolOutputs,
  summaryProvenanceNote, markAppGenerated, isAppGenerated, pruneToolOutputs, isJunkSummary, standInSummary, summaryOrStandIn,
  estimateTokens, summarizePrompt, UNKNOWN_CLOUD_WINDOW, UNKNOWN_LOCAL_WINDOW, type CompactionConfig,
} from '../src/main/harness/compaction';
import { rebuildHistory } from '../src/main/harness/history-rebuild';
import { resolveProfile } from '../src/main/harness/capability-profile';
import { messagesTokens, messageTokens, requestFixedTokens } from '../src/main/harness/message-size';
import { COMPACTION_PROMPT } from '../src/main/harness/prompts/compaction';
import { transformParams } from '../src/main/providers/chatgpt-model';
import { HARNESS, makeSession, scriptModel, drainTurn, hangingFirstCallModel, FAKE_SUMMARY, SHORT_FAKE_SUMMARY, type ScriptStep } from './helpers/harness-fakes';

const user = (t: string): ModelMessage => ({ role: 'user', content: t } as any);
const asst = (t: string): ModelMessage => ({ role: 'assistant', content: t } as any);
const app = (t: string) => markAppGenerated(user(t));
const call = (...ids: string[]) => ({ role: 'assistant', content: ids.map(id => ({ type: 'tool-call', toolCallId: id, toolName: 'Read', input: {} })) } as any);
const result = (id: string, chars = 100): ModelMessage => ({ role: 'tool', content: [{ type: 'tool-result', toolCallId: id, toolName: 'Read', output: { type: 'text', value: 'x'.repeat(chars) } }] } as any);
const image = (id: string, bytes = 1000): ModelMessage => ({ role: 'tool', content: [{ type: 'tool-result', toolCallId: id, toolName: 'Read', output: { type: 'content', value: [{ type: 'file', mediaType: 'image/png', data: Buffer.alloc(bytes) }] } }] } as any);
const text = (m: any) => (typeof m.content === 'string' ? m.content : m.content?.map((p: any) => p.text ?? '').join(''));
const PRODUCTION_RESERVE = { ...HARNESS, limits: { maxTokens: 16_000 } };
const summaries = (events: any[]) => events.filter(e => e.type === 'compact-summary');
const base = { fixedCost: 2000, summaryOverhead: 512, maxTokens: 16_000 };

/** A scripted model that records every call's full options (prompt, tools, toolChoice, output cap). */
function recording(steps: ScriptStep[], calls: any[]) {
  const inner = scriptModel(steps);
  return new MockLanguageModelV4({ doStream: async (o: any) => { calls.push(o); return inner.doStream(o); } });
}
const requestOf = (c: any) => c.prompt.filter((m: any) => m.role !== 'system');
/** Run `fn` with the session's abort controller set, as it is during a real turn. */
async function inTurn<T>(session: any, fn: () => Promise<T>): Promise<T> {
  session.abort = new AbortController();
  try { return await fn(); } finally { session.abort = null; }
}

describe('deciding when a conversation is too long', () => {
  it('scales the reply reserve, margin, trigger and kept tail with the window, and honours the provider cap and unknown windows', () => {
    // [window, fixedCost, reply reserve, summary room, margin, trigger, kept tail]
    for (const [c, fixedCost, replyReserve, summaryAllowance, margin, trigger, tail] of [
      [8192, 2000, 2048, 1548, 256, 5376, 844], [32768, 8000, 8192, 6192, 1024, 23040, 3760], [1_000_000, 8000, 16000, 13107, 10000, 973488, 20000],
    ]) expect(planContextBudget({ contextLength: c, fixedCost, summaryOverhead: 512, maxTokens: 16000 })).toMatchObject({ replyReserve, summaryAllowance, margin, trigger, tail });
    expect(planContextBudget({ ...base, contextLength: 32768, providerInputLimit: 12000, maxTokens: 64000 }).contextLength).toBe(12000);
    // The summary's own room is not squeezed by a small reply cap or a reasoning allowance.
    expect(planContextBudget({ ...base, contextLength: 272000, fixedCost: 8000, maxTokens: 1000, reasoningAllowance: 50000 }).summaryAllowance).toBe(13107);
    expect(planContextBudget({ ...base, contextLength: 8192, estimatedInput: 5000 }).replyCap).toBe(2936);
    expect(planContextBudget({ ...base, contextLength: 8192, fixedCost: 9000 }).status).toBe('cannot-fit');
    // Unknown window: local assumption by default, a given assumption otherwise, a known window always wins, a provider cap still binds — and it is reported as a guess.
    const unknown = { ...base, contextLength: null };
    expect(planContextBudget(unknown)).toMatchObject({ contextLength: UNKNOWN_LOCAL_WINDOW, estimatedWindow: true });
    expect(planContextBudget({ ...unknown, assumedWindow: UNKNOWN_CLOUD_WINDOW })).toMatchObject({ contextLength: 250_000, estimatedWindow: true });
    expect(planContextBudget({ ...unknown, providerInputLimit: 8192 })).toMatchObject({ contextLength: 8192, replyReserve: 2048 });
    expect(planContextBudget({ ...base, contextLength: 128_000, assumedWindow: UNKNOWN_CLOUD_WINDOW }).contextLength).toBe(128_000);
  });

  it('keeps the compaction trigger below the request trimmer on every window size', () => {
    expect(contextBudget({ contextLength: 32_768, maxTokens: 16_000 })).toEqual({ replyReserve: 8192, trimBudget: 23_552, triggerTokens: 21_196 });
    expect(contextBudget({ contextLength: 8192, maxTokens: 16_000 })).toEqual({ replyReserve: 2048, trimBudget: 5120, triggerTokens: 4608 });
    expect(contextBudget({ contextLength: 200_000, maxTokens: 16_000 })).toEqual({ replyReserve: 16_000, trimBudget: 182_976, triggerTokens: 150_000 });
    expect(contextBudget({ contextLength: null, maxTokens: 16_000 })).toEqual({ replyReserve: 16_000, trimBudget: 15_744, triggerTokens: 14_169 });
    expect(contextBudget({ contextLength: null, maxTokens: 4096 }).trimBudget).toBe(UNKNOWN_LOCAL_WINDOW - 4096 - 1024);
    expect(contextBudget({ contextLength: null, maxTokens: 4096, assumedWindow: UNKNOWN_CLOUD_WINDOW }).trimBudget).toBe(250_000 - 4096 - 1024);
  });

  it('summarises only above the trigger, trusting the provider\'s count over its own estimate', () => {
    const cfg: CompactionConfig = { contextLength: 8192, triggerTokens: 6144, protectedTokens: 4000, minPruneSavings: 1000, pruneToChars: 2000 };
    expect(planCompaction([user('hi')], cfg, 100).action).toBe('none');
    expect(planCompaction([user('hi')], cfg, 7000).action).toBe('summarize');
    expect(planCompaction([user('hi')], cfg, 0).action).toBe('none');
    expect(planCompaction([user('y'.repeat(30_000))], cfg, 0).action).toBe('summarize');
  });

  it('accepts a candidate only if it is measured under the trigger minus the tail and really smaller; it may free a reply the original lacked', () => {
    const p = planContextBudget({ ...base, contextLength: 8192 });
    const big = [user('x'.repeat(24000))]; const brief = [user('brief')];
    expect(validateCompactionCandidate(p, big, brief)).toBe('fits');
    expect(validateCompactionCandidate(p, brief, brief)).toBe('cannot-fit');
    const exhausted = planContextBudget({ ...base, contextLength: 8192, estimatedInput: 9000 });
    expect(exhausted).toMatchObject({ status: 'cannot-fit', replyCap: 0 });
    expect(validateCompactionCandidate(exhausted, [user('x'.repeat(28000))], brief)).toBe('fits');
    // Intrinsic failures stay refused: fixed cost beyond the window, no output allowed, an indivisible newest batch too big to keep.
    expect(validateCompactionCandidate(planContextBudget({ ...base, contextLength: 8192, fixedCost: 9000 }), big, brief)).toBe('cannot-fit');
    expect(validateCompactionCandidate(planContextBudget({ ...base, contextLength: 8192, maxTokens: 0 }), big, brief)).toBe('cannot-fit');
    const largeBatch = [user('summary'), call('one'), result('one', 16000)];
    expect(validateCompactionCandidate(planContextBudget({ ...base, contextLength: 8192, fixedCost: 5000 }), big, largeBatch)).toBe('cannot-fit');
    expect(validateCompactionCandidate(p, big, largeBatch)).toBe('cannot-fit');
  });
});

describe('choosing which recent messages stay verbatim', () => {
  const at = (h: ModelMessage[], from: number) => estimateTokens(h.slice(from));
  const rows: { name: string; h: ModelMessage[]; tails: number[]; expected: number }[] = [];
  const row = (name: string, h: ModelMessage[], tails: number[], expected: number) => rows.push({ name, h, tails, expected });
  const longTurn = [user('goal'), call('a', 'b'), result('a'), result('b'), asst('working'.repeat(100)), call('c', 'd'), result('c'), result('d'), asst('done')];
  row('a long first turn splits between complete parallel batches', longTurn, [at(longTurn, 5), at(longTurn, 6)], 5);
  const noticed = [user('long task'.repeat(200)), asst('work'.repeat(200)), app('bg finished'), app('bg again')];
  row('app notices are not turns: they stay with the reply before them', noticed, [at(noticed, 2), 1, 0], 0);
  row('a single message or an empty history cuts nothing', [user('only')], [1], 0);
  row('an empty history cuts nothing', [], [100], 0);
  const bigReply = [user('old'), asst('old answer'), user('new request'), asst('oversized reply'.repeat(100))];
  row('a newest turn whose reply alone is oversized is kept whole', bigReply, [1], 2);
  const bigAsk = [user('old'), asst('old answer'), user('new request'.repeat(200)), asst('short reply')];
  row('an oversized request is not cut off from a short reply that fits', bigAsk, [at(bigAsk, 3)], 2);
  const trailing = [user('old'), asst('old answer'), user('new request'), asst('large reply'.repeat(200)), app('bg finished')];
  row('trailing app notices stay with their turn', trailing, [at(trailing, 4), 1], 2);
  const withImage = [user('first'), asst('answer'), user('second'), call('img'), image('img')];
  row('an image result stays with its call; plain chat cuts at a turn', withImage, [at(withImage, 2)], 2);
  row('an image result stays with its call under a tiny allowance', withImage, [1], 3);
  const afterBatch = [user('goal'), call('a'), result('a'), asst('progress'.repeat(300)), call('b'), result('b'), asst('done')];
  row('splits after a completed batch, never at a result or follow-up', afterBatch, [at(afterBatch, 5), 1, 0], 4);
  const parallel = [user('goal'), call('a'), result('a'), call('b', 'c'), result('b', 10_000), result('c'), result('b'), asst('done'), app('helper finished'), app('another')];
  row('an oversized newest parallel batch with split results keeps its trailing notices', parallel, [at(parallel, 8), 1, 0], 3);
  const mixed = [user('old'), call('old'), result('old'), call('img', 'text'), image('img', 10_000), result('text'), result('img'), app('notice')];
  row('a batch mixing an image and plain results is indivisible', mixed, [at(mixed, 7), 1, 0], 3);
  const later = [user('goal'), call('a'), result('a'), call('b'), result('b'), result('a'), user('next')];
  row('a call pairs with its LAST result, even after a later batch', later, [at(later, 3)], 6);
  row('a call pairs with its last result: the batch stays whole to the cut', later.slice(0, -1), [1], 1);
  row('a call with no result keeps its batch whole to the end', [user('goal'), call('missing'), user('next')], [1], 1);
  it.each(rows)('$name', ({ h, tails, expected }) => {
    for (const t of tails) expect(selectCompactionCut(h, t)).toBe(expected);
  });

  it('indexes results once instead of rescanning the history for every call', () => {
    let reads = 0;
    const watched = (id: string): ModelMessage => new Proxy(result(id), { get(t, k, r) { if (k === 'content') reads++; return Reflect.get(t, k, r); } });
    const h = [user('goal'), ...Array.from({ length: 200 }, (_, i) => [call(`i${i}`), watched(`i${i}`)]).flat(), user('next')];
    expect(selectCompactionCut(h, at(h, h.length - 1))).toBe(h.length - 1);
    expect(reads).toBeLessThan(2000);   // sizing reads each once; indexing adds a bounded number, not one per call
  });
});

describe('what the summariser is shown', () => {
  it('shortens only the biggest tool outputs (text inside content outputs too), never files or the history itself, and refuses when only user text is oversized', () => {
    const original = [user('do this'), result('large', 12_000), result('small', 4000), user('continue')];
    const snapshot = JSON.stringify(original);
    const cap = estimateTokens(original) - 900;
    const copy = fitSummaryToolOutputs(original, cap)!;
    expect(estimateTokens(copy)).toBeLessThanOrEqual(cap);
    expect((copy[1] as any).content[0].output.value).toContain('[output shortened]');
    expect((copy[2] as any).content[0].output.value).toHaveLength(4000);
    expect(copy[0]).toBe(original[0]); expect(copy[3]).toBe(original[3]);
    expect(JSON.stringify(original)).toBe(snapshot);

    const content = { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'a', toolName: 'Read', output: { type: 'content', value: [
      { type: 'text', text: 'L'.repeat(12000) }, { type: 'file', mediaType: 'image/png', data: Buffer.from([1, 2]) }, { type: 'text', text: 's'.repeat(1000) }] } }] } as any;
    const history = [user('goal'), content, user('next')];
    const cut = fitSummaryToolOutputs(history, estimateTokens(history) - 500)!;
    const parts = (cut[1] as any).content[0].output.value;
    expect(parts[0].text).toContain('[output shortened]');
    expect(parts[1]).toBe(content.content[0].output.value[1]); expect(parts[2]).toBe(content.content[0].output.value[2]);

    const long = [user('x'.repeat(8000))];
    expect(fitSummaryToolOutputs(long, estimateTokens(long))).toEqual(long);
    expect(fitSummaryToolOutputs(long, 5)).toBeNull();
  });

  it('names app-written messages in a trailing note (by their opening words) without editing any message, and never mistakes a human message for one', () => {
    const imagePart = { type: 'image', image: Buffer.from([1, 2, 3]), mediaType: 'image/png' };
    const withImage = markAppGenerated({ role: 'user', content: [{ type: 'text', text: 'status with screenshot' }, imagePart] } as ModelMessage);
    expect(summaryProvenanceNote([withImage])).toContain('"status with screenshot"');
    expect((withImage.content as any[])[1]).toBe(imagePart);

    const original = [user('fix this'), app('finished'), user('<project-rule source="x">rules</project-rule>'), user('[Earlier conversation summary]\nold')];
    const before = JSON.stringify(original);
    const note = summaryProvenanceNote(original);
    expect(note).toContain('"finished"');
    for (const human of ['fix this', 'project-rule', 'Earlier conversation summary']) expect(note).not.toContain(human);
    expect(JSON.stringify(original)).toBe(before);
    expect(summaryProvenanceNote([app('a'.repeat(100))])).toContain(`"${'a'.repeat(80)}…"`);

    for (const t of ['<project-rule source="x">hi</project-rule>', '[Earlier conversation summary]\nhi', '<specialists-status>hi', '[App-generated, not from the user]\nhi']) {
      expect(isAppGenerated(user(t))).toBe(false);
      expect(summaryProvenanceNote([user(t)])).toBe('');
      expect(isAppGenerated(rebuildHistory([{ type: 'user-message', data: { text: t } }] as any)[0])).toBe(false);
    }
  });

  it('keeps app provenance when a history is rebuilt from saved events (skill bodies and injected reports)', () => {
    expect(summaryProvenanceNote(rebuildHistory([{ type: 'skill-invoked', data: { body: 'skill instructions', args: 'user arguments' } }] as any))).toContain('"skill instructions user arguments"');
    const history = rebuildHistory([{ type: 'user-message', data: { text: 'fix login' } }, { type: 'user-message', data: { text: 'helper finished', injected: 'specialist-report' } }] as any);
    const note = summaryProvenanceNote(history);
    expect(note).toContain('"helper finished"');
    expect(note).not.toContain('fix login');
    expect(history[1].content).toBe('helper finished');
  });

  it('asks for a handoff with the structure the next turn depends on', () => {
    for (const idea of [/## Goal/, /## User decisions/, /explicit approvals/, /older user request in Goal/, /3 short exact quotations/]) expect(COMPACTION_PROMPT).toMatch(idea);
    expect(summarizePrompt()).toBe(COMPACTION_PROMPT);
    expect(summarizePrompt('  tests  ')).toContain('tests');
    expect(summarizePrompt('tests')).toMatch(/not a new instruction or approval/);
  });
});

describe('refusing a useless summary, and the app-written stand-in', () => {
  it('treats empty, tool-call markup and implausibly short answers as junk, but real prose as a summary', () => {
    const prose = 'The user wants the login bug fixed. We read the auth files and found the expired token check. Next: patch it and run the tests.';
    for (const junk of ['', '   \n', '<tool_call>{"name":"Read"}</tool_call>', '<function=Read>x</function>', '<|tool_call|>x<|/tool_call|>', '{"name":"Read","arguments":{"file_path":"a"}}', 'Done.']) {
      expect(isJunkSummary(junk, 5000), junk).toBe(true);
    }
    expect(isJunkSummary(prose, 5000)).toBe(false);
    expect(isJunkSummary(`${prose}\n<tool_call>{"name":"Read"}</tool_call>`, 5000)).toBe(false);
    expect(isJunkSummary('<tool_call>{"name":"Read"}</tool_call> ok', 5000)).toBe(true);   // nothing real is left once the markup is stripped
    expect(isJunkSummary('ok, that is done', 20)).toBe(false);   // a tiny span only needs a tiny note
  });

  it('lists what the user asked for, oldest first and shortened, carries an earlier stand-in forward, and skips other app messages', () => {
    const note = standInSummary([user('first ask'), asst('answer'), app('helper finished'), user(`second ${'w'.repeat(400)}`)]);
    expect(note).toMatch(/not the model/);
    expect(note.indexOf('- first ask')).toBeGreaterThan(-1);
    expect(note.indexOf('- first ask')).toBeLessThan(note.indexOf('- second'));
    expect(note).toMatch(/- second w+…/);
    expect(note).not.toContain('helper finished');
    expect(note).not.toContain('w'.repeat(300));
    const again = standInSummary([app(note), user('third ask')]);
    expect(again).toContain('- first ask');
    expect(again.indexOf('- first ask')).toBeLessThan(again.indexOf('- third ask'));
    expect(standInSummary([asst('only me')])).not.toContain('\n- ');
    const many = standInSummary(Array.from({ length: 30 }, (_, i) => user(`ask ${i} ${'z'.repeat(200)}`)));
    expect(many.length).toBeLessThan(2500);
    expect(many).toContain('- ask 29');   // the most recent asks win when room runs out
  });

  it('uses the model\'s summary when it is usable and fits, else the stand-in only where allowed', () => {
    const span = [user('goal')];
    expect(summaryOrStandIn('real summary', () => true, span, false)).toBe('real summary');
    expect(summaryOrStandIn('real summary', () => false, span, true)).toMatch(/- goal/);
    expect(summaryOrStandIn('real summary', () => false, span, false)).toBe('');
    expect(summaryOrStandIn('  ', () => true, span, true)).toMatch(/- goal/);
  });
});

describe('the legacy prune transform (kept to decode older saved histories)', () => {
  const cfg: CompactionConfig = { contextLength: 8192, triggerTokens: 6144, protectedTokens: 4000, minPruneSavings: 1000, pruneToChars: 2000 };
  const bigImage = (n: number) => ({ role: 'tool', content: [{ type: 'tool-result', toolCallId: 't1', toolName: 'Read', output: { type: 'content', value: [{ type: 'text', text: 'Read image shot.png' }, { type: 'file', mediaType: 'image/png', data: { type: 'data', data: Buffer.alloc(n) } }] } }] } as any);
  it('cuts old tool output but not recent output, never a non-tool message, and returns untouched messages by identity', () => {
    const pruned = pruneToolOutputs([result('old', 40_000), user('mid'), result('recent', 40_000)], cfg);
    expect((pruned[0] as any).content[0].output.value).toContain('[pruned');
    expect((pruned[0] as any).content[0].output.value.length).toBeLessThanOrEqual(cfg.pruneToChars + 128);
    expect((pruned[2] as any).content[0].output.value).toHaveLength(40_000);
    expect((pruneToolOutputs([user('u'.repeat(40_000))], cfg)[0] as any).content).toBe('u'.repeat(40_000));
    // WHY identity: the session diffs per message to learn whether a compaction really changed history; a rebuilt copy of a no-op bumps the accepted-history revision.
    const short = result('short', 10); const filler = user('x'.repeat(40_000));
    const out = pruneToolOutputs([short, result('big', 40_000), filler], cfg);
    expect(out[0]).toBe(short); expect(out[2]).toBe(filler);
    expect((out[1] as any).content[0].output.value).toContain('[pruned');
  });
  it('collapses an old image to its text plus a note, and leaves one inside the protected window alone', () => {
    const tight = { ...cfg, protectedTokens: 1000, pruneToChars: 4000 };
    const out = pruneToolOutputs([bigImage(500_000), user('x'.repeat(8000))], tight);
    const output = (out[0] as any).content[0].output;
    expect(output.type).toBe('text');
    expect(output.value).toMatch(/Read image shot\.png[\s\S]*\[image pruned/);
    expect(JSON.stringify(out[0])).not.toContain('"data"');
    expect((pruneToolOutputs([bigImage(500)], { ...tight, protectedTokens: 100_000 })[0] as any).content[0].output.type).toBe('content');
  });
});

describe('an automatic summary, as the model and provider see it', () => {
  it('reuses the chat\'s own system text, tools and history prefix with tool use switched off, reports its own usage, and the next request is summary plus the kept tail', async () => {
    const calls: any[] = []; const events: any[] = []; let compacted: any[] = [];
    const session: any = makeSession({ contextLength: 32_768, seedBulkHistoryTokens: 25_000, harness: PRODUCTION_RESERVE,
      onEvent: e => { events.push(e); if (e.type === 'compact-summary') compacted = [...session.history]; },
      model: recording([{ text: FAKE_SUMMARY, usage: { inputTokens: 4321, outputTokens: 55 } }, { text: 'answer' }], calls) });
    const before = session.acceptedHistory().messages;
    await drainTurn(session, 'continue');
    expect(summaries(events)).toHaveLength(1);
    expect(summaries(events)[0].data.usage).toMatchObject({ inputTokens: 4321, outputTokens: 55 });
    const [summaryCall, turnCall] = calls;
    expect(summaryCall.prompt[0].content).toBe(turnCall.prompt[0].content);
    expect(summaryCall.tools.map((t: any) => t.name)).toEqual(turnCall.tools.map((t: any) => t.name));
    expect(summaryCall.tools.length).toBeGreaterThan(0);
    expect(summaryCall.toolChoice).toEqual({ type: 'none' });
    expect(turnCall.toolChoice).not.toEqual({ type: 'none' });
    const body = summaryCall.prompt.slice(1, -1);
    expect(body.length).toBeGreaterThan(10);
    expect(body.map(text)).toEqual(before.slice(0, body.length).map(text));   // the retired span is the front of history, byte for byte
    expect(text(summaryCall.prompt.at(-1))).toMatch(/^Create a concise handoff/);
    // ChatGPT's adapter must drop the output cap yet keep history, tools and system text.
    const adapted = transformParams(summaryCall, 'summary-cache');
    expect(adapted.prompt).toEqual(summaryCall.prompt.slice(1));
    expect(adapted.providerOptions?.openai).toMatchObject({ instructions: summaryCall.prompt[0].content, promptCacheKey: 'summary-cache' });
    expect(adapted.tools).toEqual(summaryCall.tools);
    expect(JSON.stringify(adapted)).not.toContain('maxOutputTokens');
    // Nothing was silently trimmed: the turn's request is exactly the summary then the kept tail.
    expect(text(compacted[0])).toMatch(/^\[Earlier conversation summary\]/);
    expect(requestOf(turnCall).map((m: any) => m.content[0].text)).toEqual(compacted.map(m => m.content));
    expect(compacted.length).toBeGreaterThan(2);
  });

  it('a second summary leaves the span byte-identical; app messages are named only in the final instruction; a prunable tool result is not pruned for it', async () => {
    const calls: any[] = []; const events: any[] = [];
    const bulk = Array.from({ length: 12 }, (_, i) => [user(`question ${i} ${'x'.repeat(4000)}`), asst(`answer ${i} ${'y'.repeat(4000)}`)]).flat();
    const a: any = makeSession({ contextLength: 32_768, onEvent: e => events.push(e), model: recording([{ text: FAKE_SUMMARY }, { text: 'answer' }], calls) });
    a.seedHistory([app('[Earlier conversation summary]\nSUMMARY 1.'), app('helper finished its report'), ...bulk]);
    const before = a.acceptedHistory().messages;
    await drainTurn(a, 'continue');
    expect(summaries(events)).toHaveLength(1);
    const body = calls[0].prompt.slice(1, -1);
    expect(body.map(text)).toEqual(before.slice(0, body.length).map(text));
    const instruction = text(calls[0].prompt.at(-1));
    expect(instruction).toMatch(/written by the app, not by the user/);
    expect(instruction).toContain('"[Earlier conversation summary] SUMMARY 1."');
    expect(instruction).toContain('"helper finished its report"');

    // WHY: the provider cached the UNPRUNED bytes of the previous request, so a pruned copy would make the summary cold from that message on.
    const calls2: any[] = []; const events2: any[] = [];
    const b: any = makeSession({ contextLength: 16_384, harness: PRODUCTION_RESERVE, onEvent: e => events2.push(e),
      model: recording([{ text: 'a', usage: { inputTokens: 13_000 } }, { text: FAKE_SUMMARY }, { text: 'b' }], calls2) });
    b.seedHistory([user('read the file'), call('c1'), result('c1', 6000), asst('here is a long answer ' + 'w'.repeat(28_000))]);
    await drainTurn(b, 'thanks'); await drainTurn(b, 'and then?');
    expect(summaries(events2)).toHaveLength(1);
    const strip = (p: any[]) => JSON.stringify(p.filter(m => m.role !== 'system').slice(0, 4));
    expect(strip(calls2[1].prompt)).toBe(strip(calls2[0].prompt));
    expect(calls2[1].prompt.find((m: any) => m.role === 'tool').content[0].output.value).toHaveLength(6000);
  });

  it('plans an unknown window from the profile: cloud (250k) sends as is with a full reply allowance, this computer (32k) summarises first', async () => {
    const run = async (onThisComputer: boolean) => {
      const events: any[] = []; const calls: any[] = [];
      const profile = resolveProfile({ providerType: 'openai-compatible', modelId: 'm', contextLength: null, onThisComputer });
      const s = makeSession({ profile, seedBulkHistoryTokens: 22_000, harness: PRODUCTION_RESERVE, onEvent: e => events.push(e), model: recording([{ text: FAKE_SUMMARY }, { text: 'answer' }], calls) });
      await drainTurn(s, 'continue');
      return { summaries: summaries(events).length, calls: calls.length, cap: calls.at(-1).maxOutputTokens };
    };
    expect(await run(false)).toEqual({ summaries: 0, calls: 1, cap: 16_000 });
    expect(await run(true)).toMatchObject({ summaries: 1, calls: 2 });
  });

  it('on a small window: shortens a huge old tool result only for the summary, keeps the recent turn, and refuses (sending everything) when the span cannot be shortened', async () => {
    const calls: any[] = []; const events: any[] = [];
    const output = 'y'.repeat(20_000);
    const a: any = makeSession({ contextLength: 8192, harness: PRODUCTION_RESERVE, onEvent: e => events.push(e), model: recording([{ text: FAKE_SUMMARY }, { text: 'answer' }], calls) });
    const original = [user('read the file'), call('read'), result('read', 20_000), user('recap briefly')];
    a.seedHistory(original);
    await drainTurn(a, 'continue');
    expect(summaries(events)).toHaveLength(1);
    expect(JSON.stringify(calls[0].prompt)).not.toContain(output);
    expect((original[2] as any).content[0].output.value).toHaveLength(20_000);   // the accepted result was never pruned
    expect(requestOf(calls[1]).map((m: any) => m.content[0].text)).toEqual([`[Earlier conversation summary]\n${FAKE_SUMMARY}`, 'recap briefly', 'continue']);

    const calls2: any[] = []; const events2: any[] = [];
    const currentTurn = `continue ${'x'.repeat(3200)}`;
    const b: any = makeSession({ contextLength: 8192, seedBulkHistoryTokens: 4000, harness: PRODUCTION_RESERVE, onEvent: e => events2.push(e), model: recording([{ text: FAKE_SUMMARY }, { text: 'answer' }], calls2) });
    const seeded = [...b.history, user(currentTurn)];
    await drainTurn(b, currentTurn);
    expect(summaries(events2)).toHaveLength(0);
    expect(b.history.slice(0, seeded.length)).toEqual(seeded);
    expect(calls2).toHaveLength(1);
    expect(requestOf(calls2[0]).map((m: any) => m.content[0].text)).toEqual(seeded.map(m => m.content));
  });

  it('keeps room for the summary itself: the shortened span, the instruction, the summary allowance and the margin all fit the window', async () => {
    const calls: any[] = [];
    const model = recording([{ text: 'summary' }], calls);
    const s: any = makeSession({ contextLength: 8192, model });
    await inTurn(s, () => s.generateSummary(model, [user('goal'), result('big', 28000)], {}));
    const p = planContextBudget({ contextLength: 8192, fixedCost: requestFixedTokens(s.systemText, {}), summaryOverhead: Math.ceil(summarizePrompt().length / 4), maxTokens: 256 });
    const span = requestOf(calls[0]).slice(0, -1);
    expect(p.fixedCost + messagesTokens(span) + messageTokens(user(summarizePrompt())) + p.summaryAllowance + p.margin).toBeLessThanOrEqual(p.contextLength);
  });
});

describe('when the summary cannot be used', () => {
  it('does not try again for the same history, and new input lifts the ban without inventing a summary', async () => {
    const calls: any[] = []; const events: any[] = [];
    const s: any = makeSession({ contextLength: 8192, tools: [], onEvent: e => events.push(e), model: recording([{ throwError: 'x' }, { throwError: 'y' }, { text: 'done' }, { text: FAKE_SUMMARY }, { text: 'done' }], calls) });
    s.seedHistory([user('original ' + 'a'.repeat(12000)), asst('ack')]);
    await s.send('continue ' + 'c'.repeat(9000));
    expect(summaries(events)).toHaveLength(0);
    expect(calls).toHaveLength(3);   // the summary, its one retry, then the chat request
    await s.send('new input ' + 'b'.repeat(500));
    expect(s.failedCompactionRevision).not.toBe(s.capture.revision);
    expect(summaries(events)).toHaveLength(0);

    const calls2: any[] = [];
    const failer = recording([{ throwError: 'summary unavailable' }], calls2);
    const t: any = makeSession({ contextLength: 8192, tools: [], model: failer });
    t.seedHistory([user('goal ' + 'a'.repeat(12000)), asst('ack'), user('continue ' + 'b'.repeat(11000))]);
    await inTurn(t, async () => {
      expect(await t.maybeCompact(failer, {})).toBe(false);
      expect(await t.maybeCompact(failer, {})).toBe(false);
    });
    expect(calls2).toHaveLength(2);   // the first try plus its one retry; the second maybeCompact asks nothing
  });

  it('leaves history and the picture-dedupe cache alone when the summary fails or leaves too little room; a sendable chat is never stood in for', async () => {
    const events: any[] = [];
    const a: any = makeSession({ contextLength: 4096, onEvent: e => events.push(e), model: scriptModel([{ text: 'unused' }]) });
    const bigTool = result('t1', 5000); const filler = user('x'.repeat(8000));
    a.seedHistory([bigTool, filler]);
    a.shownImages.set('/fake/shot.png', 111);
    expect(await a.compactNow()).toEqual({ ok: false, reason: 'summary-failed' });
    expect(a.shownImages.size).toBe(1);
    expect([a.history[0], a.history[1]]).toEqual([bigTool, filler]);

    const roomy: any = makeSession({ contextLength: 8192, onEvent: e => events.push(e), model: scriptModel([{ text: 'x'.repeat(12_000) }]) });
    roomy.seedHistory([user('original goal'), asst('working '.repeat(1000)), user('continue')]);
    const original = roomy.history.slice();
    expect(await roomy.compactNow()).toEqual({ ok: false, reason: 'summary-failed' });   // a completed summary that leaves no room for the next request
    expect(roomy.history).toEqual(original);

    const sendable: any = makeSession({ contextLength: 32768, onEvent: e => events.push(e), model: scriptModel([{ text: '' }, { text: '' }]) });
    const full = [user('first request ' + 'x'.repeat(4000)), asst('done'), user('new request')];
    sendable.seedHistory(full);
    expect(await sendable.compactNow()).toEqual({ ok: false, reason: 'summary-failed' });
    expect(sendable.history).toEqual(full);

    const empty = makeSession({ model: scriptModel([{ text: 'unused' }]) });
    expect(await empty.compactNow()).toEqual({ ok: false, reason: 'nothing-to-compact' });
    expect(summaries(events)).toHaveLength(0);
    expect(events.some(e => e.type === 'session-error')).toBe(false);
  });

  it('continues on an app-written note when the chat is too full to send and its old part cannot be summarised; pairing still holds', async () => {
    const events: any[] = [];
    const s: any = makeSession({ contextLength: 4096, onEvent: e => events.push(e), model: scriptModel([{ text: SHORT_FAKE_SUMMARY }]) });
    s.seedHistory([user('ORIGINAL REQUEST ' + 'x'.repeat(16000)), call('a'), result('a'), user('new request')]);
    expect((await s.compactNow()).ok).toBe(true);
    const h = s.history as any[];
    expect(h[0].content).toMatch(/not the model/);
    expect(h[0].content).toContain('- ORIGINAL REQUEST xxx');
    expect(h[0].content.length).toBeLessThan(1000);
    expect(h.at(-1)).toEqual(user('new request'));
    const ids = (type: string, key: string) => h.flatMap(m => Array.isArray(m.content) ? m.content.filter((p: any) => p.type === type).map((p: any) => p[key]) : []);
    expect(ids('tool-result', 'toolCallId')).toEqual(ids('tool-call', 'toolCallId'));
    expect(summaries(events)).toHaveLength(1);
  });

  it('never loses the turn when the summary stream stalls: Stop ends it and the session still works', async () => {
    const events: any[] = []; let hung = false;
    const s = makeSession({ contextLength: 8192, seedBulkHistoryTokens: 4000, onEvent: e => events.push(e), model: hangingFirstCallModel(() => { hung = true; }) });
    const turn = drainTurn(s, 'continue');
    await expect.poll(() => hung).toBe(true);
    s.interrupt();
    await turn;
    expect(events.some(e => e.type === 'user-interrupt')).toBe(true);
    expect(summaries(events)).toHaveLength(0);
    await drainTurn(s, 'again');
    expect(events.some(e => e.type === 'turn-complete')).toBe(true);
  });

  it('decides each step from fresh input: summarises after a low-usage turn, not at all when the old part is trivial, and never more than once per turn', async () => {
    const calls: any[] = []; const events: any[] = [];
    const a = makeSession({ contextLength: 8192, tools: [], onEvent: e => events.push(e), model: recording([{ text: 'first reply', usage: { inputTokens: 3800 } }, { text: SHORT_FAKE_SUMMARY }], calls) });
    await a.send('first task ' + 'a'.repeat(15000));
    await a.send('new large request ' + 'x'.repeat(9000));
    expect(summaries(events)).toHaveLength(1);
    expect(calls[1].prompt.some((m: any) => JSON.stringify(m).includes('first task'))).toBe(true);   // the summary read the old turn; nothing trimmed

    const ev2: any[] = [];
    const reads = (n: number) => ({ toolCalls: [{ name: 'Read', input: { file_path: `${n}.txt` } }], usage: { inputTokens: n === 0 ? 7000 : 3500 } });
    const b = makeSession({ contextLength: 4096, onEvent: e => ev2.push(e), model: scriptModel([reads(1), reads(2), reads(3), { text: 'done' }]) });
    b.seedHistory([asst('aa'), user('u1'), asst('bb'), user('u2')]);
    await drainTurn(b, 'go');
    expect(summaries(ev2).length).toBeLessThanOrEqual(1);
    expect(ev2.some(e => e.type === 'turn-complete')).toBe(true);
    const ev3: any[] = [];
    const c = makeSession({ contextLength: 8192, onEvent: e => ev3.push(e), model: scriptModel([reads(0), { text: 'done' }]) });
    await drainTurn(c, 'read the big file');
    expect(summaries(ev3)).toHaveLength(0);   // busy but nothing worth summarising: the turn simply finishes
    expect(ev3.some(e => e.type === 'turn-complete')).toBe(true);
  });
});

describe('a resumed conversation that was rebuilt from saved events', () => {
  const OLD = 'x'.repeat(24_000);
  const prompts = (steps: ScriptStep[]) => { const sink: any[] = []; const inner = scriptModel(steps);
    return { sink, model: new MockLanguageModelV4({ doStream: async (o: any) => { sink.push(o.prompt); return inner.doStream(o); } }) }; };
  it.each(['raw', 'portable'] as const)('fits only the outgoing request of a %s rebuilt history, never the accepted history', async mode => {
    const { sink, model } = prompts([{ text: 'done' }]); const events: any[] = [];
    const s = makeSession({ contextLength: 8192, tools: [], harness: PRODUCTION_RESERVE, model, onEvent: e => events.push(e) });
    s.seedHistory([user('old goal ' + OLD), asst('ack'), call('kept'), result('kept'), user('recent question')] as any, {
      eventUuids: ['old', 'ack', 'call', 'result', 'recent'], messageOrigins: [['old'], ['ack'], ['call'], ['result'], ['recent']], restoreMode: 'reconstructed',
      ...(mode === 'portable' ? { transformation: { kind: 'summary', summaryEventUuid: 'old' } } : {}) });
    await s.send('continue');
    expect(summaries(events)).toHaveLength(0);
    expect(sink).toHaveLength(1);
    expect(JSON.stringify(sink[0])).not.toContain(OLD);
    expect(sink[0].filter((m: any) => m.role === 'tool' || (Array.isArray(m.content) && m.content.some((p: any) => p.type === 'tool-call'))).map((m: any) => m.role)).toEqual(['assistant', 'tool']);
    expect(JSON.stringify(s.acceptedHistory().messages)).toContain(OLD);
  });

  it.each(['exact', 'live'] as const)('never trims an unsummarisable %s history', async mode => {
    const { sink, model } = prompts([{ text: 'done' }]); const events: any[] = [];
    const s: any = makeSession({ contextLength: 8192, tools: [], harness: PRODUCTION_RESERVE, model, onEvent: e => events.push(e) });
    const h = [user('protected goal ' + OLD), asst('ack'), user('recent question')];
    if (mode === 'exact') s.seedHistory(h, { eventUuids: ['o', 'a', 'r'], messageOrigins: [['o'], ['a'], ['r']], restoreMode: 'exact' }); else s.history = h;
    await s.send('continue');
    expect(sink).toHaveLength(1);
    expect(JSON.stringify(sink[0])).toContain(OLD);
    expect(summaries(events)).toHaveLength(0);
    expect(JSON.stringify(s.acceptedHistory().messages)).toContain(OLD);
  });

  it('only a committed summary, or clearing, ends the recovery trimming; defaults pick reconstructed without a seed and exact with one', async () => {
    const flag = (s: any) => s.legacyReopenFit;
    const none: any = makeSession({ contextLength: 8192 }); none.seedHistory([user('a')]);
    const exact: any = makeSession({ contextLength: 8192 }); exact.seedHistory([user('a')], { eventUuids: ['a'], messageOrigins: [['a']] });
    expect([flag(none), flag(exact)]).toEqual([true, false]);

    const rebuilt = { eventUuids: ['a', 'b', 'c', 'd', 'e'], messageOrigins: [['a'], ['b'], ['c'], ['d'], ['e']], restoreMode: 'reconstructed' as const };
    const manual: any = makeSession({ contextLength: 8192, model: scriptModel([{ throwError: 'u' }, { throwError: 'u' },
      { text: 'A concise handoff: the goal was stated, the work is under way, and the latest request is next.' }]) });
    manual.seedHistory([user('goal ' + 'x'.repeat(4000)), asst('working'), user('latest')], { eventUuids: ['a', 'b', 'c'], messageOrigins: [['a'], ['b'], ['c']], restoreMode: 'reconstructed' });
    expect(await manual.compactNow()).toEqual({ ok: false, reason: 'summary-failed' });
    expect(flag(manual)).toBe(true);
    expect(await manual.compactNow()).toEqual({ ok: true });
    expect(flag(manual)).toBe(false);

    const model = scriptModel([{ text: 'A concise handoff.' }]);
    const auto: any = makeSession({ contextLength: 8192, model });
    auto.seedHistory([user('old ' + 'x'.repeat(9000)), asst('ack'), user('next'), asst('ack'), user('latest')], rebuilt);
    await inTurn(auto, async () => { expect(await auto.maybeCompact(model, {}, true)).toBe(true); });
    expect(flag(auto)).toBe(false);

    const cleared: any = makeSession({ contextLength: 8192, tools: [], harness: PRODUCTION_RESERVE, model: scriptModel([{ text: 'ack', usage: { inputTokens: 6000 } }, { text: 'ack', usage: { inputTokens: 6000 } }, { text: 'done' }]) });
    cleared.seedHistory([user('reconstructed')], { eventUuids: ['old'], messageOrigins: [['old']], restoreMode: 'reconstructed' });
    expect(cleared.clearHistory()).toEqual({ ok: true });
    expect(flag(cleared)).toBe(false);
  });

  it('after a successful automatic summary the retired rule is no longer vouched for, yet its mention in prose is not loaded guidance', async () => {
    const rule = '<project-rule source="rules/old.md">\nRULE-OLD\n</project-rule>';
    const model = scriptModel([{ text: FAKE_SUMMARY + ' Summary mentions RULE-OLD' }]);
    const s: any = makeSession({ contextLength: 8192, model });
    s.seedHistory([user('old ' + 'x'.repeat(9000)), app(rule), asst('ack'), user('next'), asst('ack'), user('latest')]);
    await inTurn(s, async () => { expect(await s.maybeCompact(model, {}, true)).toBe(true); });
    expect(s.retainedTriggerMessages.has(rule)).toBe(false);
    expect(s.history[0].content).toContain('RULE-OLD');
  });
});

describe('where a manual summary cuts and where the chat stops dimming', () => {
  const rule = (n: number) => app(`<project-rule source="r${n}">\nRule body ${n}\n</project-rule>`);
  it('counts only real user messages as turns: the newest real turn always stays and rules never count as turns', async () => {
    const two = makeSession({ contextLength: 4096, model: scriptModel([{ text: SHORT_FAKE_SUMMARY }]) });
    two.seedHistory([user('USER-A: fix the login bug'), asst('looking'), result('t1', 20), rule(1), rule(2), user('USER-B: also check signup')]);
    expect(await two.compactNow()).toEqual({ ok: true });
    expect((two as any).history.at(-1).content).toBe('USER-B: also check signup');

    const three: any = makeSession({ contextLength: 4096, model: scriptModel([{ text: SHORT_FAKE_SUMMARY }]) });
    three.seedHistory([user('USER-A: turn one'), asst('ack A'), rule(1), user('USER-B: turn two'), asst('ack B'), rule(2), user('USER-C: turn three')]);
    expect(await three.compactNow()).toEqual({ ok: true });
    expect(three.history[0].content).toContain('[Earlier conversation summary]');
    expect(three.history[1].content).toBe('USER-C: turn three');
    expect(JSON.stringify(three.history)).not.toContain('USER-A');
  });

  it('names the turn opener at the start of the kept tail, looking past rules and stopping at an earlier summary', () => {
    const start = (history: any[], origins: Array<string[] | null>, cut: number) => {
      const s: any = makeSession({ contextLength: 4096 }); s.history = history; s.historyOrigins = origins; return s.retainedTurnStart(cut);
    };
    expect(start([user('A'), asst('a'), user('B'), asst('b')], [['uA'], ['aa'], ['uB'], ['ab']], 2)).toBe('uB');
    expect(start([user('A'), asst('a1'), asst('a2')], [['uA'], ['a1'], ['a2']], 2)).toBe('uA');
    expect(start([user('A'), app('<project-rule/>'), asst('a')], [['uA'], null, ['aa']], 2)).toBe('uA');
    expect(start([app('[Earlier conversation summary]\nold'), asst('a1'), asst('a2')], [['sum'], ['a1'], ['a2']], 2)).toBeNull();
    expect(start([user('A'), asst('a')], [['uA']], 1)).toBeNull();
  });
});

describe('the picture-dedupe cache follows the window actually sent', () => {
  it('forgets a picture trimmed out of the request, but keeps one still inside it', () => {
    const shot = (id: string) => ({ role: 'tool', content: [{ type: 'tool-result', toolCallId: id, toolName: 'Read', output: { type: 'content', value: [{ type: 'text', text: 'Read shot.png' }, { type: 'file', mediaType: 'image/png', data: { type: 'data', data: Buffer.alloc(64) } }] } }] } as any);
    const trimmed: any = makeSession({ contextLength: 4096 });
    trimmed.seedHistory([user('look'), shot('t1'), user('x'.repeat(40_000))]);
    trimmed.shownImages.set('/fake/shot.png', { mtime: 111, toolCallId: 't1' });
    expect(trimmed.fitToContext(trimmed.history).some((m: any) => m.role === 'tool')).toBe(false);
    expect(trimmed.shownImages.has('/fake/shot.png')).toBe(false);

    const kept: any = makeSession({ contextLength: 4096 });
    kept.seedHistory([user('look'), shot('t1'), user('again')]);
    kept.shownImages.set('/fake/shot.png', { mtime: 111, toolCallId: 't1' });
    kept.fitToContext(kept.history);
    expect(kept.shownImages.get('/fake/shot.png')).toEqual({ mtime: 111, toolCallId: 't1' });
  });
});
