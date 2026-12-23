import { describe, it, expect, vi } from 'vitest';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import {
  splitMarkdownBlocks, blockChunks, definitionsOf, withDefinitions, startStream, advanceStream,
  splitOpenList, scanOpenList, openListStart, OPEN_LIST_CHUNK_ITEMS, type ListScan,
  type MarkdownBlocks, type StreamView,
} from './markdown-blocks';
import { scanOpenTable, tableSplitOf, type TableScan } from './markdown-open-table';
import { MARKDOWN_STREAM_CORPUS, tokenDeltas, prefixesOf } from '../../../tests/helpers/markdown-stream-corpus';
import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from '../../../tests/helpers/cpu-budget';

// Counts how much text is handed to the markdown parser, so the cost pin below
// measures what the splitter really parses rather than what it claims to. Wraps
// remark-parse (the module the splitter imports) and passes through unchanged.
const parsed = vi.hoisted(() => ({ chars: 0 }));
vi.mock('remark-parse', async (importOriginal) => {
  const actual = await importOriginal<typeof import('remark-parse')>();
  return {
    default: function countingRemarkParse(this: any, ...args: any[]) {
      (actual.default as any).apply(this, args);
      const parse = this.parser;
      this.parser = (doc: string, file: unknown) => {
        parsed.chars += doc.length;
        return parse(doc, file);
      };
    },
  };
});

// The parser react-markdown uses (remark-parse + remark-gfm), for the reference.
const parser = unified().use(remarkParse).use(remarkGfm);

/** Top-level nodes of `md` with source positions removed, so trees parsed from
 *  different offsets compare by meaning. Link definitions are left out: they draw
 *  nothing, and each piece carries copies of them (withDefinitions). */
function forest(md: string): unknown[] {
  const strip = (node: any): any => {
    const { position: _p, children, ...rest } = node;
    return children ? { ...rest, children: children.map(strip) } : rest;
  };
  return ((parser.parse(md) as any).children as any[]).filter((n) => n.type !== 'definition').map(strip);
}

/** The pieces parsed as the bubble draws them: each with the message's definitions. */
function pieceForest(state: MarkdownBlocks): unknown[] {
  const defs = state.whole ? '' : definitionsOf(state).join('\n\n');
  return blockChunks(state).flatMap((text) => forest(withDefinitions(text, defs)));
}

/** Streams `prefixes` through the splitter the way MarkdownContent does. */
function stream(prefixes: string[], visit: (state: MarkdownBlocks, prefix: string, prev: MarkdownBlocks | null) => void) {
  let state: MarkdownBlocks | null = null;
  for (const prefix of prefixes) {
    const prev = state;
    state = splitMarkdownBlocks(prefix, prev);
    visit(state, prefix, prev);
  }
}

const everyCharacter = (md: string) => Array.from({ length: md.length }, (_, i) => md.slice(0, i + 1));

// Pure CPU work (150 seeded documents re-parsed at every character): budgeted in CPU time, not
// wall time — tests/helpers/cpu-budget.ts says why. (Alone ~3 s; a starved verify run passed
// the old 90 s wall limit, raised twice before from the 30 s default.)
// Measured 2026-12-19: ~3 s of CPU alone, 7.8 s in a single run at machine load ~90, and 36.1 s (the worst seen)
// inside `verify.sh --full` at load ~95, where dozens of workers share the cores and caches — the default 30 s budget
// failed that run with nothing regressed. 90 s is ~2.5x that worst case; a per-character cost turning per-message
// (n² to n³) over these documents still overshoots it by an order of magnitude.
const STREAM_PROPERTY_CPU_BUDGET_MS = 90_000;
describe('splitMarkdownBlocks while a reply streams', { timeout: CPU_BOUND_WALL_LIMIT_MS }, () => {
  budgetCpuPerTest(STREAM_PROPERTY_CPU_BUDGET_MS);
  for (const sample of MARKDOWN_STREAM_CORPUS) {
    it(`parses the pieces of "${sample.name}" exactly as the whole message, at every character`, () => {
      stream(everyCharacter(sample.md), (state, prefix) => {
        const chunks = blockChunks(state);
        // The pieces are the message, cut only between blocks …
        if (prefix.trim()) expect(chunks.join('')).toBe(prefix);
        // … and drawing them one by one reads exactly like drawing it whole.
        expect(pieceForest(state), `prefix ${JSON.stringify(prefix)}`).toEqual(forest(prefix));
      });
    });

    it(`never changes a finished block of "${sample.name}" once it is frozen`, () => {
      stream(everyCharacter(sample.md), (state, prefix, prev) => {
        if (!prev || prev.whole || state.whole) return;
        expect(state.frozen.slice(0, prev.frozen.length), `prefix ${JSON.stringify(prefix)}`).toEqual(prev.frozen);
        expect(state.frozenDefs.slice(0, prev.frozenDefs.length)).toEqual(prev.frozenDefs);
        expect(state.frozenEnd).toBeGreaterThanOrEqual(prev.frozenEnd);
      });
    });
  }

  it('keeps the pieces when a link definition appears, and hands it to every piece', () => {
    const md = MARKDOWN_STREAM_CORPUS.find((s) => s.name === 'reference-style links defined later')!.md;
    let last: MarkdownBlocks | null = null;
    stream(prefixesOf(tokenDeltas(md)), (state) => { expect(state.whole).toBe(false); last = state; });
    expect(definitionsOf(last!)).toEqual(['[docs]: https://example.com/docs "Docs"', '[other]: https://example.com/other']);
  });

  it('falls back to one whole render once a footnote or a nested definition appears, and stays there', () => {
    const footnotes = MARKDOWN_STREAM_CORPUS.find((s) => s.name === 'footnotes defined in another block')!.md;
    for (const md of [footnotes, 'Quote:\n\n> [x]: https://a.example\n\nSee [x].\n\nEnd.']) {
      let sawWhole = false;
      stream(prefixesOf(tokenDeltas(md)), (state) => {
        if (sawWhole) expect(state.whole).toBe(true);
        sawWhole ||= state.whole;
      });
      expect(sawWhole, md).toBe(true);
    }
  });

  it('parses only the unfinished tail on each update, not the whole reply', () => {
    const md = MARKDOWN_STREAM_CORPUS.find((s) => s.name === 'long mixed reply')!.md;
    let state: MarkdownBlocks | null = null;
    let wholeChars = 0;
    parsed.chars = 0;
    for (const prefix of prefixesOf(tokenDeltas(md.repeat(4)))) {
      wholeChars += prefix.length;
      state = splitMarkdownBlocks(prefix, state);
    }
    const parsedChars = parsed.chars;
    // A whole-message re-parse per delta grows with the square of the reply; the
    // tail is a block or two. Measured ~3% here; 10% leaves room without letting
    // a regression to whole-message parsing through.
    expect(parsedChars).toBeGreaterThan(0);
    expect(parsedChars / wholeChars).toBeLessThan(0.1);
    expect(state!.frozen.length).toBeGreaterThan(40);
  });

  it('parses only the unfinished tail even when raw HTML sits near the top', () => {
    const md = '<!-- note -->\n\n<br>\n\n' + MARKDOWN_STREAM_CORPUS.find((s) => s.name === 'long mixed reply')!.md.repeat(4);
    let state: MarkdownBlocks | null = null;
    let wholeChars = 0;
    parsed.chars = 0;
    for (const prefix of prefixesOf(tokenDeltas(md))) {
      wholeChars += prefix.length;
      state = splitMarkdownBlocks(prefix, state);
    }
    expect(parsed.chars / wholeChars).toBeLessThan(0.1);
  });

  it('starts over when the content is replaced rather than appended to', () => {
    const a = splitMarkdownBlocks('one\n\ntwo\n\nthree\n\nfour');
    const b = splitMarkdownBlocks('ONE\n\ntwo\n\nthree\n\nfour', a);
    expect(blockChunks(b).join('')).toBe('ONE\n\ntwo\n\nthree\n\nfour');
    expect(b.frozen[0].text).toBe('ONE\n\n');
  });

  // Seeded random documents built from the constructs that interact across lines (setext underlines,
  // empty list items, indented code, tables, fences, HTML, CRLF). Three tests so each has its own CPU budget.
  it.each([20260923, 7, 991])('parses random documents exactly as the whole message, at every character (seed %i)', (firstSeed) => {
    const FRAGS = ['para text', 'more *words*', '# h', '#', '##x', '===', '---', '-', '- item', '  - nested', '1. one', '3) three', '> quote', '>', 'lazy', '```', '```js', '~~~', '    indented', '\t tab', '| a | b |', '| - | - |', '|---|', '<details>', '<summary>s</summary>', '</details>', '<div>', '</div>', '<!--', '-->', '***', '* star', '+ plus', '[x]: http://a', '[x]', '[^1]', 'http://example.com', '/tmp/a.txt', '  ', '', '', '', 'a  ', 'b\\', '<pre>', '</pre>', '* * *', '1.', '10. ten', '- [ ] task', 'Setext', '===', '  ```', '```  ', '> ```', '> - x', '   - three', '    - four', '<b>x</b>', '', '', '', '', '    code', '> ', '1) x', '- ', '* ', '```py', 'x | y', '--- | ---', '<details><summary>t</summary>', '[a][x]', '![i](p.png)', '  1. y', '    ', '\t- tabbed', '> > deep', '#     spaced', 'Title\n---'];
    let seed = firstSeed;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let d = 0; d < 50; d++) {
      const lines = Array.from({ length: 3 + Math.floor(rnd() * 14) }, () => FRAGS[Math.floor(rnd() * FRAGS.length)]);
      const md = lines.join(rnd() < 0.1 ? '\r\n' : '\n');
      let whole: unknown[];
      stream(everyCharacter(md), (state, prefix) => {
        // A few odd prefixes trip a development-only assertion inside
        // mdast-util-gfm-task-list-item on the WHOLE parse too (production
        // builds carry no assertions); those say nothing about splitting.
        try { whole = forest(prefix); } catch { return; }
        expect(pieceForest(state), `prefix ${JSON.stringify(prefix)}`).toEqual(whole);
      });
    }
  });
});

describe('advanceStream: the groups a growing message is drawn as', { timeout: CPU_BOUND_WALL_LIMIT_MS }, () => {
  budgetCpuPerTest();
  const run = (prefixes: string[], first = prefixes[0]) => {
    let view: StreamView = startStream(first);
    const views: StreamView[] = [];
    for (const p of prefixes) { view = advanceStream(view, p); views.push(view); }
    return views;
  };
  const keysAndText = (v: StreamView) => v.groups.map((g) => [g.key, g.source]);

  for (const sample of MARKDOWN_STREAM_CORPUS) {
    it(`groups "${sample.name}" back into the message, and never changes a settled group`, () => {
      const views = run(everyCharacter(sample.md));
      views.forEach((v, i) => {
        if (v.blocks?.whole) return;
        const text = v.groups.map((g) => g.source).join('');
        // The groups are the message (bar blank text no block has claimed yet).
        expect(v.drawn.startsWith(text) && !v.drawn.slice(text.length).trim()).toBe(true);
        for (const g of v.groups) expect(v.drawn.startsWith(g.source, g.key)).toBe(true);
        const prev = views[i - 1];
        if (prev && !prev.blocks?.whole) {
          // A settled group never changes its text; only a definition it names
          // arriving later can give it new definitions in front.
          for (let k = 0; k < prev.settled.length; k++) {
            if (v.settled[k].defs === prev.settled[k].defs) expect(v.settled[k]).toBe(prev.settled[k]);
            else expect([v.settled[k].key, v.settled[k].draw]).toEqual([prev.settled[k].key, prev.settled[k].draw]);
          }
        }
      });
    });
  }

  it('keeps what was drawn as one document in group 0 once the message starts to grow', () => {
    const drawn = 'Intro\n\n![pic](https://x.com/p.png)\n\npara\n\nnext';
    const [v1, v2, v3] = run([drawn + ' word', drawn + ' word\n\nNew', drawn + ' word\n\nNew para\n\nMore'], drawn);
    expect(keysAndText(v1)).toEqual([[0, drawn + ' word']]);
    expect(keysAndText(v2)).toEqual([[0, drawn + ' word\n\n'], [drawn.length + 7, 'New']]);
    expect(v3.groups[0]).toEqual(v2.groups[0]);
    // Only the last piece stays live: group 0 and "New para" are both final.
    expect(v3.settled.length).toBe(2);
  });

  it('draws a closed <details> run as one group and freezes it; a comment is just its own group', () => {
    const md = '<!-- note -->\n\nA\n\n<details>\n<summary>S</summary>\n\nin one\n\nin two\n\n</details>\n\nB\n\nC\n\nD';
    const v = run(prefixesOf(tokenDeltas(md))).at(-1)!;
    expect(v.groups.map((g) => g.source)).toEqual([
      '<!-- note -->\n\n', 'A\n\n', '<details>\n<summary>S</summary>\n\nin one\n\nin two\n\n</details>\n\n', 'B\n\n', 'C\n\n', 'D',
    ]);
    expect(v.settled.length).toBe(5);
  });

  it('keeps an open <details> run unsettled, drawing each piece on its own until it closes', () => {
    const open = 'A\n\n<details>\n<summary>S</summary>\n\none\n\ntwo\n\nthree';
    const v = run(prefixesOf(tokenDeltas(open))).at(-1)!;
    expect(v.settled.map((g) => g.source)).toEqual(['A\n\n']);
    expect(v.groups.length).toBe(5);
  });

  // A bare <details> pairs only when a <summary> block comes next; once a
  // finished block that is not one follows, it stays text for good and must not
  // hold every later group unsettled (re-walked on every word).
  it('settles the groups after a <details> that can never pair', () => {
    const md = 'A\n\n<details>\n\nnot a summary\n\nB\n\nC\n\nD\n\nE\n\nF';
    const v = run(prefixesOf(tokenDeltas(md))).at(-1)!;
    expect(v.settled.length).toBeGreaterThanOrEqual(v.groups.length - 2);
  });

  it('starts over as one document when the content is replaced, then splits the next append', () => {
    const views = run(['one\n\ntwo', 'one\n\ntwo\n\nthree', 'ONE\n\ntwo', 'ONE\n\ntwo\n\nthree']);
    expect(keysAndText(views[2])).toEqual([[0, 'ONE\n\ntwo']]);
    expect(keysAndText(views[3])).toEqual([[0, 'ONE\n\ntwo\n\n'], [10, 'three']]);
  });

  it('carries each link definition only to the groups that name its label', () => {
    const v = run(prefixesOf(tokenDeltas('See [x].\n\nplain [y]\n\n[x]: https://a.example\n\nEnd [X] and [ x ].'))).at(-1)!;
    expect(v.groups.map((g) => [g.source.trim(), g.defs, g.paints])).toEqual([
      ['See [x].', '[x]: https://a.example', true], ['plain [y]', '', true], ['[x]: https://a.example', '', false],
      // Labels match as micromark matches them: case and inner spaces do not count.
      ['End [X] and [ x ].', '[x]: https://a.example', true],
    ]);
  });

  it('gives a label only its FIRST definition, and re-draws only the groups that name a changed one', () => {
    const md = 'Uses [a].\n\nUses [b].\n\nNone here.\n\n[A]: /first\n[b]: /b\n[a]: /second';
    const views = run(prefixesOf(tokenDeltas(md)));
    const last = views.at(-1)!;
    expect(last.groups[0].defs).toBe('[A]: /first');
    expect(last.groups[1].defs).toBe('[b]: /b');
    // Once "[a]: /second" starts, nothing already drawn changes: [a] is won by /first.
    const at = views.findIndex((v) => v.drawn.includes('[a]: /s'));
    for (let i = at; i < views.length - 1; i++) {
      for (const g of views[i + 1].groups.slice(0, 3)) expect(views[i].groups.find((x) => x.key === g.key)).toBe(g);
    }
  });
});

// An open fence must be found however streamed words line up: its code start is recorded only once the
// opening line has its ending, and missing it means every word re-colours the whole fence. A matrix of
// preface x characters per update x fence shape.
// CPU-budgeted like the first group: each case is ~0.25 s of CPU, but took 8 s of wall time at load 64
// and passed 30 s on a busier machine.
describe('an open code fence is found however the words arrive', { timeout: CPU_BOUND_WALL_LIMIT_MS }, () => {
  budgetCpuPerTest();
  const body = (n: number) => Array.from({ length: n }, (_, i) => `  const value${i} = compute(${i}, "row-${i}");`).join('\n');
  const prefaces: Record<string, string> = {
    'after a blank line': 'Here is the whole file:\n\n',
    'right after a paragraph line, no blank line': 'Here is the whole file:\n',
    'after a line holding only spaces, indenting the opener': 'Here is the whole file:\n  ',
    'right after a list item': '- first item\n',
    'right after a heading': '# The file\n',
    'as the very first thing in the message': '',
    // A message already split into pieces (an earlier paragraph), then a fence with no blank line before it: the
    // whole opener and its line ending can arrive in one update that is added to the live piece.
    'after an earlier paragraph, then a paragraph line with no blank line': 'Intro.\n\nHere is the whole file:\n',
    'after an earlier paragraph, then a line of spaces': 'Intro.\n\nHere is the whole file:\n  ',
    'after an earlier paragraph, then a list item': 'Intro.\n\n- first item\n',
  };
  const shapes: Record<string, [string, string]> = {
    'backticks with a language': ['```ts', '```'],
    'bare backticks': ['```', '```'],
    'tildes': ['~~~', '~~~'],
    'four backticks': ['````js', '````'],
  };
  const steps = [1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 20, 40];

  /** Streams `message` `step` characters at a time; returns the update lengths at which the open fence was NOT recorded. */
  function missesFor(message: string, windows: [number, number][], step: number): number[] {
    let view: StreamView = startStream('');
    const missing: number[] = [];
    for (let end = step; end < message.length + step; end += step) {
      const len = Math.min(end, message.length);
      view = advanceStream(view, message.slice(0, len));
      if (windows.some(([from, to]) => len >= from && len < to) && view.groups.at(-1)!.fenceAt === undefined) missing.push(len);
    }
    return missing;
  }

  for (const [pName, preface] of Object.entries(prefaces)) {
    for (const [fName, [open, close]] of Object.entries(shapes)) {
      it(`${fName}, ${pName}: recorded at every update size`, () => {
        const opening = `${open}\n`;
        const message = `${preface}${opening}export function generated() {\n${body(60)}\n}\n${close}\n`;
        const from = message.indexOf(opening, preface.length) + opening.length;
        const to = message.lastIndexOf(close);
        const bad: string[] = [];
        for (const step of steps) {
          const m = missesFor(message, [[from, to]], step);
          if (m.length) bad.push(`${step}/update: first miss after ${JSON.stringify(message.slice(Math.max(0, m[0] - 12), m[0]))}`);
        }
        expect(bad).toEqual([]);
      });
    }
  }

  it('an opener split as two backticks then the rest is recorded', () => {
    const message = `Here is the file:\n\`\`\`ts\n${body(30)}\n\`\`\`\n`;
    const cut = message.indexOf('```') + 2;
    let view: StreamView = startStream('');
    for (const part of [message.slice(0, cut), message.slice(0, cut + 4)]) view = advanceStream(view, part);
    expect(view.groups.at(-1)!.fenceAt).not.toBeUndefined();
  });

  it('a second fence after a closed one is recorded too', () => {
    const one = `First:\n\n\`\`\`ts\n${body(30)}\n\`\`\`\nThen directly after:\n\`\`\`py\n${body(30)}\n`;
    const secondOpen = one.indexOf('```py\n') + 6;
    for (const step of steps) {
      expect(`${step}: ${missesFor(one, [[secondOpen, one.length + 1]], step).length}`).toBe(`${step}: 0`);
    }
  });

  it('the splitter reads a bounded amount of text per update for a 300-line fence', () => {
    const message = `Here is the file:\n\`\`\`ts\n${body(300)}\n\`\`\`\n`;
    for (const step of [3, 7]) {
      parsed.chars = 0;
      missesFor(message, [], step);
      // Parsed once at the opening line and once at the close, never per update: well under 4x the message.
      expect(parsed.chars).toBeLessThan(4 * message.length);
    }
  });
});

// A long tight list still being typed is cut into finished chunks plus a tail; together they give back
// exactly the text.
describe('splitOpenList', () => {
  const item = (i: number) => `- item ${i} /home/u/p${i}.ts`;
  const list = (n: number) => Array.from({ length: n }, (_, i) => item(i)).join('\n') + '\n';

  it('is null while the list is short, then freezes whole chunks and keeps a 20-39 item tail', () => {
    expect(splitOpenList(list(2 * OPEN_LIST_CHUNK_ITEMS - 1))).toBeNull();
    for (const n of [40, 59, 60, 61, 500]) {
      const s = splitOpenList(list(n))!;
      expect(s.chunks.join('') + s.tail, `n=${n}`).toBe(list(n));
      expect(s.chunks.every((c) => c.split('\n').length - 1 === OPEN_LIST_CHUNK_ITEMS)).toBe(true);
      const tailItems = s.tail.split('\n').filter((l) => l.startsWith('- ')).length;
      expect(tailItems).toBeGreaterThanOrEqual(OPEN_LIST_CHUNK_ITEMS);
      expect(tailItems).toBeLessThan(2 * OPEN_LIST_CHUNK_ITEMS);
    }
  });

  it('reads only the new lines per update and agrees with a fresh scan', () => {
    let scan: ListScan | null = null;
    let md = '';
    for (let n = 1; n <= 300; n++) {
      md += item(n) + '\n';
      const before = scan?.scanned ?? 0;
      scan = scanOpenList(md, scan)!;
      // The cursor only moves over the text that arrived (one line), never back to the start.
      expect(scan.scanned - before).toBeLessThanOrEqual(item(n).length + 1);
      const fresh = scanOpenList(md, null)!;
      expect(scan.chunks).toEqual(fresh.chunks);
      expect(scan.itemStarts.slice(0, scan.itemCount)).toEqual(fresh.itemStarts.slice(0, fresh.itemCount));
    }
  });

  it('keeps the first number of an ordered list', () => {
    const s = splitOpenList(Array.from({ length: 50 }, (_, i) => `${i + 5}. step ${i}`).join('\n') + '\n')!;
    expect(s.ordered).toBe(true);
    expect(s.start).toBe(5);
  });

  it('refuses shapes that markdown reads across items', () => {
    const base = list(60);
    for (const [name, extra] of [
      ['another bullet', '* star\n'],
      ['a task', '- [ ] todo\n'],
      ['a rule', '---\n'],
      ['a shallow indent', ' - odd\n'],
      ['a heading after a lazy gap', '  indented\n# head\n'],
      ['nested marker in an item', '- - nested\n'],
      ['html', '- <b>x</b>\n'],
    ] as const) {
      expect(splitOpenList(base + extra), name).toBeNull();
    }
    // once refused, still refused as text follows
    const bad = scanOpenList(base + '* star\n', null)!;
    expect(bad.bad).toBe(true);
    expect(splitOpenList(base + '* star\n- x\n', bad)).toBeNull();
  });

  it('accepts nested items and lazy continuation lines', () => {
    const s = splitOpenList(Array.from({ length: 50 }, (_, i) => `- p${i}\n  - child\n    deeper\n- q${i}\nlazy`).join('\n') + '\n');
    expect(s).not.toBeNull();
  });

  it('finds a list that ends the text after other paragraphs, and refuses one that could join an earlier list', () => {
    const l = list(50);
    expect(openListStart(l)).toBe(0);
    expect(openListStart(`Intro:\n\nMore.\n\n${l}`)).toBe('Intro:\n\nMore.\n\n'.length);
    expect(openListStart(`Intro:\n${l}`)).toBe(-1); // no blank line: the list starts inside the paragraph's block
    expect(splitOpenList(`- first\n\n${l}`)).toBeNull(); // one spaced-out list up top, tight below: not chunked
    expect(splitOpenList(`1. a\n   more\n\n${l}`)).toBeNull(); // two different lists
    expect(openListStart('```\ncode\n\n' + l)).toBe(-1); // inside an open fence
    // text that starts with blank lines must not hang the backwards walk
    expect(openListStart('\n\n')).toBe(-1);
    expect(openListStart(`\n${l}`)).toBeGreaterThanOrEqual(-1);
    expect(openListStart('\n')).toBe(-1);
    const s = splitOpenList(`Intro:\n\n${l}`)!;
    expect(s.prefix + s.chunks.join('') + s.tail).toBe(`Intro:\n\n${l}`);
  });

  it('reads fences by character and length, and refuses definitions in front', () => {
    const l = list(50);
    expect(openListStart('```\n~~~\n\nfoo\n\n' + l)).toBe(-1); // ~~~ does not close a backtick fence
    expect(openListStart('```\ncode\n```\n\n' + l)).toBeGreaterThan(0);
    expect(openListStart('````\n```\n\nx\n\n' + l)).toBe(-1); // shorter run does not close it
    expect(openListStart('[foo]: http://x.com\n\nHi\n\n' + l)).toBe(-1);
    expect(openListStart('Hi[^1]\n\n[^1]: note\n\n' + l)).toBe(-1);
  });

  it('stops chunking when a carriage return arrives after the start', () => {
    const first = scanOpenList(list(60), null)!;
    expect(first.bad).toBe(false);
    expect(scanOpenList(list(60) + '- a\r\n- b\r\n', first)!.bad).toBe(true);
  });
});

describe('splitOpenList on spaced-out lists', () => {
  const step = (i: number) => `${i + 1}. step ${i} ${'word '.repeat(20)}\n\n${' '.repeat(String(i + 1).length + 2)}\`\`\`\n${' '.repeat(String(i + 1).length + 2)}a\n\n${' '.repeat(String(i + 1).length + 2)}- not an item\n${' '.repeat(String(i + 1).length + 2)}\`\`\`\n\n`;
  const steps = Array.from({ length: 40 }, (_, i) => step(i)).join('');

  it('chunks by size, with at least two items in every chunk and in the tail', () => {
    const s = splitOpenList(`Intro:\n\n${steps}`)!;
    expect(s.prefix + s.chunks.join('') + s.tail).toBe(`Intro:\n\n${steps}`);
    for (const c of [...s.chunks, s.tail]) expect(c.match(/^\d+\. /gm)!.length).toBeGreaterThanOrEqual(2);
    expect(s.tail.length).toBeLessThan(3500);
    expect(openListStart(`Intro:\n\n${steps}`)).toBe('Intro:\n\n'.length); // found from a fresh mount too
  });

  it('gives up when the spacing is not all alike, and keeps its chunks when text follows', () => {
    const tight = Array.from({ length: 50 }, (_, i) => `- a ${i}\n`).join('');
    expect(splitOpenList(steps + '41. tight\n42. tight\n')).toBeNull();
    expect(splitOpenList(`${tight}\n- b\n`)).toBeNull();
    expect(splitOpenList(`${tight}\n-`)).toBeNull(); // could be the next item, which would space the list out
    for (const list of [steps, `${tight}\n`]) {
      const s = splitOpenList(`${list}## A heading\n\nMore.\n`)!;
      expect(s.chunks).toEqual(splitOpenList(list)!.chunks);
      expect(s.tail.endsWith('## A heading\n\nMore.\n')).toBe(true);
    }
  });
});

describe('a tight list followed by a blank line', () => {
  const tight = Array.from({ length: 50 }, (_, i) => `- a ${i}\n`).join('');

  it('is drawn whole when what follows may be one more item, which would space the list out', () => {
    for (const next of ['-\n', '-\titem\n', '- ', '-', '  more']) expect(splitOpenList(`${tight}\n${next}`), JSON.stringify(next)).toBeNull();
  });

  // Drawing it whole for one update replaces every item on the page.
  it('keeps its chunks while a bold or numbered paragraph starts under it', () => {
    for (const next of ['*', '**Note', '2', '2024 was', '+']) expect(splitOpenList(`${tight}\n${next}`), JSON.stringify(next)).not.toBeNull();
  });
});

describe('scanOpenTable', () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => `| ${i} | ${'cell '.repeat(10)} |\n`).join('');
  const head = '| a | b |\n|:--|--:|\n';

  it('chunks the rows under the header, keeping a live tail', () => {
    for (const before of ['', 'Intro:\n\n', 'Intro:\n']) {
      const s = tableSplitOf(before + head + rows(100), scanOpenTable(before + head + rows(100)))!;
      expect(s.prefix).toBe(before);
      expect(s.head).toBe(head);
      expect(s.chunks.join('') + s.tail).toBe(rows(100));
      expect(s.tail.split('\n').length).toBeLessThan(45);
    }
  });

  it('reads only new rows per update and agrees with a fresh scan', () => {
    let scan: TableScan | null = null;
    let md = head;
    for (let n = 0; n < 200; n++) {
      md += rows(1);
      const before = scan?.scanned ?? head.length;
      scan = scanOpenTable(md, scan)!;
      expect(scan.scanned - before).toBeLessThanOrEqual(rows(1).length);
      expect(scan.chunks).toEqual(scanOpenTable(md)!.chunks);
    }
  });

  it('gives up on anything that is not a row, and on definitions or an open fence above', () => {
    const ended = scanOpenTable(`${head}${rows(50)}\n| new |\nText\n`, scanOpenTable(head + rows(50)))!;
    expect([ended.bad, ended.itemCount]).toEqual([false, 50]); // a blank line ends it; nothing is thrown away
    expect(scanOpenTable(head + rows(50) + 'loose text\n')!.bad).toBe(true);
    expect(scanOpenTable('[x]: /u\n\n' + head + rows(50))).toBeNull();
    expect(scanOpenTable('```\n' + head + rows(50))).toBeNull();
    expect(scanOpenTable('| a |\n| not a delimiter |\n')).toBeNull();
  });
});

// A spaced-out list holds blank lines, which used to mean one parse of the whole list per update.
describe('a spaced-out list while it streams', () => {
  const steps = Array.from({ length: 4 }, (_, i) => `${i + 9}. **Step** number ${i} with words\n\n   \`\`\`ts\n   const a = ${i};\n\n   b();\n   \`\`\`\n\n`).join('');
  const bullets = Array.from({ length: 4 }, (_, i) => `- point ${i} goes here\n\n  and more of it\n  - child\n\n`).join('');
  const leaves = ['1. one\n\n2. two\n\n10. ten\n\n   ten more\n\n  not deep enough\n\nend\n', '- a b\n\n- c d\n\n* e f\n\nx\n', '- a b\n\n  [x]: /u\n\n- - -\n\n- y\n'];

  it.each([steps, bullets, ...leaves])('splits exactly as a whole parse would, at every character', (md) => {
    let state: MarkdownBlocks | null = null;
    for (let n = 1; n <= md.length; n++) {
      state = splitMarkdownBlocks(md.slice(0, n), state);
      expect(pieceForest(state), `prefix ${JSON.stringify(md.slice(0, n))}`).toEqual(forest(md.slice(0, n)));
    }
  });

  it.each([steps, bullets])('is not re-parsed for words and lines that stay inside it', (md) => {
    let state: MarkdownBlocks | null = null;
    parsed.chars = 0;
    let whole = 0;
    for (const prefix of prefixesOf(tokenDeltas(md.repeat(6)))) {
      whole += prefix.length;
      state = splitMarkdownBlocks(prefix, state);
    }
    expect(parsed.chars).toBeLessThan(whole / 4);
  });
});
