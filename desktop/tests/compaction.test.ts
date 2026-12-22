import { describe, it, expect } from 'vitest';
import { estimateTokens, selectCompactionCut, fitSummaryToolOutputs, summaryProvenanceNote, markAppGenerated, isAppGenerated } from '../src/main/harness/compaction';
import type { ModelMessage } from 'ai';
import { rebuildHistory } from '../src/main/harness/history-rebuild';

const toolMsg = (id: string, chars: number): ModelMessage => ({ role: 'tool', content: [{ type: 'tool-result', toolCallId: id, toolName: 'Read', output: { type: 'text', value: 'x'.repeat(chars) } }] } as any);
const userMsg = (t: string): ModelMessage => ({ role: 'user', content: t } as any);

describe('summarizer-only tool output fitting', () => {
  it('shortens the largest tool outputs first without mutating history or splitting parallel results', () => {
    const original = [userMsg('do this'), toolMsg('large', 12_000), toolMsg('small', 4000), userMsg('continue')];
    const snapshot = JSON.stringify(original);
    const cap = estimateTokens(original) - 900;
    const copy = fitSummaryToolOutputs(original, cap);
    expect(copy).not.toBeNull();
    expect(estimateTokens(copy!)).toBeLessThanOrEqual(cap);
    expect((copy![1] as any).content[0].output.value).toContain('[output shortened]');
    expect((copy![2] as any).content[0].output.value).toHaveLength(4000);
    expect(copy![0]).toBe(original[0]);
    expect(copy![3]).toBe(original[3]);
    expect(JSON.stringify(original)).toBe(snapshot);
  });
  it('shortens only eligible text inside content outputs, largest first, without touching files or accepted history', () => {
    const large = 'L'.repeat(12000);
    const small = 's'.repeat(1000);
    const content = { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'a', toolName: 'Read', output: { type: 'content', value: [
      { type: 'text', text: large }, { type: 'file', mediaType: 'image/png', data: Buffer.from([1, 2]) }, { type: 'text', text: small },
    ] } }] } as any;
    const history = [userMsg('goal'), content, userMsg('next')];
    const snapshot = JSON.stringify(history);
    const cap = estimateTokens(history) - 500;
    const copy = fitSummaryToolOutputs(history, cap);
    expect(copy).not.toBeNull();
    expect(estimateTokens(copy!)).toBeLessThanOrEqual(cap);
    const parts = (copy![1] as any).content[0].output.value;
    expect(parts[0].text).toContain('[output shortened]');
    expect(parts[1]).toBe(content.content[0].output.value[1]);
    expect(parts[2]).toBe(content.content[0].output.value[2]);
    expect(JSON.stringify(history)).toBe(snapshot);
    expect(copy![0]).toBe(history[0]);
    expect(copy![2]).toBe(history[2]);
  });
  it('returns unchanged copy when it fits, and refuses when only user content is oversized', () => {
    const history = [userMsg('x'.repeat(8000))];
    expect(fitSummaryToolOutputs(history, estimateTokens(history))).toEqual(history);
    expect(fitSummaryToolOutputs(history, 5)).toBeNull();
  });
});

describe('group-safe retained tail', () => {
  const call = (ids: string[]) => ({ role: 'assistant', content: ids.map(id => ({ type: 'tool-call', toolCallId: id, toolName: 'Read', input: {} })) } as any);
  const result = (id: string) => toolMsg(id, 100);
  it('splits a long first turn between complete parallel batches, including multi-message results', () => {
    const history = [userMsg('goal'), call(['a', 'b']), result('a'), result('b'),
      { role: 'assistant', content: 'working'.repeat(100) } as any,
      call(['c', 'd']), result('c'), result('d'), { role: 'assistant', content: 'done' } as any];
    const tail = estimateTokens(history.slice(5));
    expect(selectCompactionCut(history, tail)).toBe(5);
    expect(selectCompactionCut(history, estimateTokens(history.slice(6)))).toBe(5);
  });
  it('prefers full turns; notices are not user turns; keeps a newest oversized group whole', () => {
    const notice = markAppGenerated(userMsg('background finished'));
    const history = [userMsg('long task'.repeat(200)), { role: 'assistant', content: 'work'.repeat(200) } as any,
      notice, markAppGenerated(userMsg('background finished again'))];
    expect(selectCompactionCut(history, estimateTokens(history.slice(2)))).toBe(0);
    expect(selectCompactionCut(history, 1)).toBe(0);
    expect(selectCompactionCut([userMsg('only')], 1)).toBe(0);
    expect(selectCompactionCut([], 100)).toBe(0);
  });
  it('retains the whole newest no-tool turn when its reply alone exceeds the tail allowance', () => {
    const history = [userMsg('old'), { role: 'assistant', content: 'old answer' } as any,
      userMsg('new request'), { role: 'assistant', content: 'oversized reply'.repeat(100) } as any];
    const cut = selectCompactionCut(history, 1);
    expect(cut).toBe(2);
    expect(history.slice(cut).map(m => m.content)).toEqual(['new request', history[3].content]);
  });
  it('does not cut off an oversized no-tool request when its short reply fits', () => {
    const history = [userMsg('old'), { role: 'assistant', content: 'old answer' } as any,
      userMsg('new request'.repeat(200)), { role: 'assistant', content: 'short reply' } as any];
    const tail = estimateTokens(history.slice(3));
    expect(selectCompactionCut(history, tail)).toBe(2);
    expect(history.slice(selectCompactionCut(history, tail))).toEqual(history.slice(2));
  });
  it('keeps an oversized no-tool turn with its trailing app notices', () => {
    const notice = markAppGenerated(userMsg('background finished'));
    const history = [userMsg('old'), { role: 'assistant', content: 'old answer' } as any,
      userMsg('new request'), { role: 'assistant', content: 'large reply'.repeat(200) } as any, notice];
    expect(selectCompactionCut(history, estimateTokens([notice]))).toBe(2);
    expect(history.slice(selectCompactionCut(history, 1))).toEqual(history.slice(2));
  });
  it('retains image-bearing result with its call, and handles no-tool chat', () => {
    const image = { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'img', toolName: 'Read', output: { type: 'content', value: [{ type: 'file', mediaType: 'image/png', data: Buffer.alloc(1000) }] } }] } as any;
    const history = [userMsg('first'), { role: 'assistant', content: 'answer' } as any, userMsg('second'), call(['img']), image];
    expect(selectCompactionCut(history, estimateTokens(history.slice(2)))).toBe(2);
    expect(selectCompactionCut(history, 1)).toBe(3);
  });
  it.each([
    {
      name: 'long first turn: split after a completed batch, not at a result or follow-up',
      build: () => [userMsg('goal'), call(['a']), result('a'), { role: 'assistant', content: 'progress'.repeat(300) } as any,
        call(['b']), result('b'), { role: 'assistant', content: 'done' } as any],
      tailFrom: 5, expected: 4,
    },
    {
      name: 'oversized newest parallel batch with multi-message results and trailing notices',
      build: () => [userMsg('goal'), call(['a']), result('a'), call(['b', 'c']),
        toolMsg('b', 10_000), result('c'), toolMsg('b', 100),
        { role: 'assistant', content: 'done' } as any,
        markAppGenerated(userMsg('helper finished')), markAppGenerated(userMsg('another helper finished'))],
      tailFrom: 8, expected: 3,
    },
    {
      name: 'oversized no-tool turn with reply and notices',
      build: () => [userMsg('old'), { role: 'assistant', content: 'old answer' } as any,
        userMsg('new'.repeat(1000)), { role: 'assistant', content: 'reply' } as any,
        markAppGenerated(userMsg('notice'))],
      tailFrom: 4, expected: 2,
    },
    {
      name: 'parallel batch with image and separate result messages',
      build: () => [userMsg('old'), call(['old']), result('old'),
        call(['img', 'text']), { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'img', toolName: 'Read', output: { type: 'content', value: [{ type: 'file', mediaType: 'image/png', data: Buffer.alloc(10_000) }] } }] } as any,
        result('text'), toolMsg('img', 100), markAppGenerated(userMsg('notice'))],
      tailFrom: 7, expected: 3,
    },
    {
      name: 'no recent messages: only app notices attach to the preceding reply',
      build: () => [userMsg('old'), { role: 'assistant', content: 'reply'.repeat(300) } as any,
        markAppGenerated(userMsg('notice')), markAppGenerated(userMsg('notice 2'))],
      tailFrom: 2, expected: 0,
    },
    {
      name: 'no recent messages: empty history',
      build: () => [], tailFrom: 0, expected: 0,
    },
  ])('$name', ({ build, tailFrom, expected }) => {
    const history = build();
    expect(selectCompactionCut(history, estimateTokens(history.slice(tailFrom)))).toBe(expected);
    if (history.length) {
      expect(selectCompactionCut(history, 1)).toBe(expected);
      expect(selectCompactionCut(history, 0)).toBe(expected);
    }
  });
  it('indexes the last result of each call without rescanning the remaining history for every call', () => {
    const size = 200;
    let contentReads = 0;
    const watchedResult = (id: string): ModelMessage => {
      const message = result(id);
      return new Proxy(message, { get(target, key, receiver) {
        if (key === 'content') contentReads++;
        return Reflect.get(target, key, receiver);
      } });
    };
    const history = [userMsg('goal'), ...Array.from({ length: size }, (_, i) =>
      [call([`id-${i}`]), watchedResult(`id-${i}`)]).flat(), userMsg('next')];
    expect(selectCompactionCut(history, estimateTokens(history.slice(-1)))).toBe(history.length - 1);
    // Message sizing reads each result once; indexing should read each result
    // only a bounded number of additional times, independent of call count.
    expect(contentReads).toBeLessThan(size * 10);
  });
  it('pairs a call with its last matching result, even after a later batch', () => {
    const history = [userMsg('goal'), call(['a']), result('a'), call(['b']), result('b'),
      result('a'), userMsg('next')];
    expect(selectCompactionCut(history, estimateTokens(history.slice(3)))).toBe(6);
    expect(selectCompactionCut(history.slice(0, -1), 1)).toBe(1);
    // Missing results still keep the call's batch indivisible to the end.
    expect(selectCompactionCut([userMsg('goal'), call(['missing']), userMsg('next')], 1)).toBe(1);
  });
  it('names a marked message with text and image parts by its text, touching nothing', () => {
    const image = { type: 'image', image: Buffer.from([1, 2, 3]), mediaType: 'image/png' };
    const text = { type: 'text', text: 'status with screenshot' };
    const original = markAppGenerated({ role: 'user', content: [text, image] } as ModelMessage);
    expect(summaryProvenanceNote([original])).toContain('- the message beginning "status with screenshot"');
    expect(original.content).toEqual([text, image]);
  });
  it('names only app-authored user-role content, and never edits the messages (cache prefix)', () => {
    const original = [userMsg('fix this'), markAppGenerated(userMsg('finished')), userMsg('<project-rule source="x">rules</project-rule>'), userMsg('[Earlier conversation summary]\nold')];
    const before = JSON.stringify(original);
    const note = summaryProvenanceNote(original);
    expect(note).toContain('"finished"');
    expect(note).not.toContain('fix this');
    expect(note).not.toContain('project-rule');
    expect(note).not.toContain('Earlier conversation summary');
    expect(JSON.stringify(original)).toBe(before);
  });
  it('a long app message is named by its first 80 characters', () => {
    const note = summaryProvenanceNote([markAppGenerated(userMsg(`${'a'.repeat(100)}`))]);
    expect(note).toContain(`"${'a'.repeat(80)}…"`);
  });
  it('does not infer origin from a human message resembling an app marker', () => {
    for (const text of ['<project-rule source="x">hi</project-rule>', '[Earlier conversation summary]\nhi', '<specialists-status>hi', '[App-generated, not from the user]\nhi']) {
      const message = userMsg(text);
      expect(isAppGenerated(message)).toBe(false);
      expect(summaryProvenanceNote([message])).toBe('');
      expect(isAppGenerated(rebuildHistory([{ type: 'user-message', data: { text } }] as any)[0])).toBe(false);
    }
  });
  it('retains skill-body provenance through event reconstruction', () => {
    const history = rebuildHistory([{ type: 'skill-invoked', data: { body: 'skill instructions', args: 'user arguments' } }] as any);
    expect(summaryProvenanceNote(history)).toContain('"skill instructions user arguments"');
  });
  it('retains injected provenance through event reconstruction', () => {
    const events = [
      { type: 'user-message', data: { text: 'fix login' } },
      { type: 'user-message', data: { text: 'helper finished', injected: 'specialist-report' } },
    ] as any;
    const history = rebuildHistory(events);
    const note = summaryProvenanceNote(history);
    expect(note).toContain('"helper finished"');
    expect(note).not.toContain('fix login');
    expect(history[1].content).toBe('helper finished');
  });
});

