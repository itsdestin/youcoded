// Searching what was said: query words, ranking, snippets, and reading the index's turns files.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encodeTurnLine } from '../src/main/chatsearch-index/index-format';
import { createContentMatcher, contentQueryTerms } from '../src/main/chatsearch-index/search-core';
import { searchTurnFiles } from '../src/main/chatsearch-index/search-files';

const turn = (c: string, t: number, x: string, day = 1) =>
  ({ conversationId: c, turn: t, ts: `2026-01-${String(day).padStart(2, '0')}T00:00:00.000Z`, text: x });

function run(query: string, turns: ReturnType<typeof turn>[]) {
  const m = createContentMatcher(query)!;
  for (const t of turns) m.add('claude', t);
  return m.results();
}

describe('contentQueryTerms', () => {
  it('splits into lower-case words and drops single letters beside real words', () => {
    expect(contentQueryTerms('  The  Printer a ')).toEqual({ phrase: 'the printer a', terms: ['the', 'printer'] });
  });
  it('searches nothing for one character or blank', () => {
    expect(contentQueryTerms('p')).toBeNull();
    expect(contentQueryTerms('   ')).toBeNull();
  });
});

describe('createContentMatcher', () => {
  it('needs every word, anywhere in the conversation', () => {
    const hits = run('printer driver', [turn('both', 1, 'my printer is dead'), turn('both', 2, 'try the driver'), turn('one', 1, 'printer only')]);
    expect(hits.map((h) => h.id)).toEqual(['both']);
  });

  it('ranks the exact phrase, then one message with all words, then words spread out', () => {
    const hits = run('printer driver', [
      turn('spread', 1, 'the printer', 9), turn('spread', 2, 'the driver', 9),
      turn('same', 1, 'driver for the printer', 8),
      turn('phrase', 1, 'reinstall the Printer   Driver please', 1),
    ]);
    expect(hits.map((h) => [h.id, h.tier])).toEqual([['phrase', 0], ['same', 1], ['spread', 2]]);
  });

  it('matches a phrase across a line break', () => {
    expect(run('printer driver', [turn('a', 1, 'the printer\ndriver')])[0].tier).toBe(0);
  });

  it('gives a short one-line snippet around the match, newest matching message first', () => {
    const long = `${'word '.repeat(40)}the printer jammed again ${'tail '.repeat(40)}`;
    const [hit] = run('printer', [turn('a', 1, 'old printer note', 1), turn('a', 2, long, 2)]);
    expect(hit.snippet).toContain('printer jammed');
    expect(hit.snippet.startsWith('…')).toBe(true);
    expect(hit.snippet.endsWith('…')).toBe(true);
    expect(hit.snippet.indexOf('printer')).toBeLessThan(40);
    expect(hit.snippet.length).toBeLessThanOrEqual(122);
    expect(hit.snippet).not.toContain('\n');
  });

  it('gives an anchor that is a literal piece of the message, for finding it in the preview', () => {
    const text = 'first line\nwhy does the Printer   jam?\nlast';
    const [hit] = run('printer', [turn('a', 1, text)]);
    expect(text).toContain(hit.anchor);
    expect(hit.anchor.startsWith('Printer   jam?')).toBe(true);
  });
});

describe('searchTurnFiles', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-content-search-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const write = (provider: string, lines: string[]) => fs.writeFileSync(path.join(dir, `${provider}-turns.jsonl`), lines.join('\n') + '\n');

  it('reads every lane, skips torn lines, and finds words JSON escapes', async () => {
    write('claude', [encodeTurnLine(turn('c1', 1, 'say "hello\u2028world" loudly')), '{"c":"torn","t":1,"x":"hello']);
    write('native', [encodeTurnLine(turn('n1', 1, 'Hello there'))]);
    const found = await searchTurnFiles(dir, 'hello', { chunkBytes: 7 });
    expect(found.hits.map((h) => `${h.provider}:${h.id}`).sort()).toEqual(['claude:c1', 'native:n1']);
    expect(found.files).toBe(2);
    expect((await searchTurnFiles(dir, '"hello')).hits.map((h) => h.id)).toEqual(['c1']);
  });

  it('keeps non-English text whole across read chunks', async () => {
    write('claude', [encodeTurnLine(turn('c1', 1, 'déjà vu — ünïcode 🙂 répété'))]);
    for (const chunkBytes of [1, 2, 3, 5]) {
      expect((await searchTurnFiles(dir, 'répété', { chunkBytes })).hits).toHaveLength(1);
    }
  });

  it('reports no files when the index was never built', async () => {
    expect(await searchTurnFiles(dir, 'anything')).toEqual({ hits: [], files: 0 });
  });
});

describe('chats holding only some of the words', () => {
  it('are reported apart, saying which words were found, so a title can supply the rest', () => {
    const m = createContentMatcher('budget printer')!;
    m.add('claude', turn('some', 1, 'the printer is out of ink'));
    m.add('claude', turn('all', 1, 'printer budget'));
    expect(m.results().map((h) => h.id)).toEqual(['all']);
    expect(m.partials()).toEqual([expect.objectContaining({ id: 'some', found: ['printer'], snippet: 'the printer is out of ink' })]);
  });
  it('are none for a one-word search', () => {
    const m = createContentMatcher('printer')!;
    m.add('claude', turn('a', 1, 'printer'));
    expect(m.partials()).toEqual([]);
  });
});
