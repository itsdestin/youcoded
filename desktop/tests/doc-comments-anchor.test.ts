// `resolveSelector` (docs/active/specs/2026-09-26-doc-comments-build-design.md §2.2): an out-of-range
// `occurrence` never clamps to a fixed index, a scoring tie goes to the earlier position (not array order), no
// occurrence is 'detached'. Also `resolveCellSelector`'s cell-presence check.
import { describe, it, expect } from 'vitest';
import { resolveSelector, resolveCellSelector, cellSelectorKey } from '../src/shared/doc-comments-anchor';
import type { CellSelector, TextQuoteSelector } from '../src/shared/doc-comments-types';

function textSelector(overrides: Partial<TextQuoteSelector>): TextQuoteSelector {
  return { type: 'TextQuoteSelector', exact: '', prefix: '', suffix: '', occurrence: 0, ...overrides };
}

describe('resolveSelector — exact match', () => {
  it('anchors at the recorded offsets when the quote appears once with matching context', () => {
    const fullText = 'The quick brown fox jumps over the lazy dog.';
    const sel = textSelector({ exact: 'brown fox', prefix: 'quick ', suffix: ' jumps', occurrence: 0 });
    const start = fullText.indexOf('brown fox');
    expect(resolveSelector(fullText, sel)).toEqual({ start, end: start + 'brown fox'.length });
  });
});

describe('resolveSelector — moved text', () => {
  it('still anchors a uniquely-occurring quote even though its recorded prefix/suffix no longer match anywhere', () => {
    // WHY it must anchor: prefix/suffix only disambiguate MULTIPLE candidates; they never gate a unique match.
    const fullText = 'Totally different neighbors now: TARGET word here, in a new place.';
    const sel = textSelector({
      exact: 'TARGET word',
      prefix: 'stale prefix that no longer appears ',
      suffix: ' stale suffix that no longer appears',
      occurrence: 0,
    });
    const start = fullText.indexOf('TARGET word');
    expect(resolveSelector(fullText, sel)).toEqual({ start, end: start + 'TARGET word'.length });
  });
});

describe('resolveSelector — ambiguous repeated phrase', () => {
  it('resolves to the occurrence whose surrounding text is the closest match', () => {
    const fullText = 'xa PHRASE ax and later yb PHRASE by and later zc PHRASE cz.';
    const sel = textSelector({ exact: 'PHRASE', prefix: 'yb ', suffix: ' by', occurrence: 0 });
    const start = fullText.indexOf('yb PHRASE by') + 'yb '.length;
    expect(resolveSelector(fullText, sel)).toEqual({ start, end: start + 'PHRASE'.length });
  });
});

describe('resolveSelector — not found', () => {
  it('reports detached when the exact text has zero occurrences', () => {
    const fullText = 'Nothing here matches anything in particular.';
    const sel = textSelector({ exact: 'nonexistent phrase', prefix: '', suffix: '', occurrence: 0 });
    expect(resolveSelector(fullText, sel)).toBe('detached');
  });
});

describe('resolveSelector — whitespace tolerance', () => {
  it('matches despite different internal whitespace between the selector and the document (same tolerance as findQuote)', () => {
    const fullText = 'Line one.\n  Line   two continues here.\nLine three.';
    const sel = textSelector({
      exact: 'Line two continues',
      prefix: 'one.\n  ',
      suffix: ' here',
      occurrence: 0,
    });
    // Assert the LITERAL substring and exact start/end: a whitespace-collapsed compare would pass an
    // off-by-one, and callers slice `fullText` with these numbers directly.
    const literal = 'Line   two continues'; // the document's ACTUAL internal spacing
    const start = fullText.indexOf(literal);
    expect(start).toBeGreaterThan(-1);
    expect(resolveSelector(fullText, sel)).toEqual({ start, end: start + literal.length });
  });
});

describe('resolveSelector — occurrence out of range', () => {
  it('never clamps to a fixed index: scores every remaining occurrence and takes the best one', () => {
    const fullText =
      'nope TARGET wrongctx here. Filler in between padding text that is unrelated. ' +
      'yes TARGET rightctx appears finally.';
    // Only two occurrences exist; `occurrence: 7` names a match that was
    // never even created against THIS document — it must be ignored, not
    // read as "the 8th" or clamped to "the last".
    const sel = textSelector({ exact: 'TARGET', prefix: 'yes ', suffix: ' rightctx', occurrence: 7 });
    const start = fullText.indexOf('yes TARGET rightctx') + 'yes '.length;
    expect(resolveSelector(fullText, sel)).toEqual({ start, end: start + 'TARGET'.length });
  });
});

describe('resolveSelector — scoring tie', () => {
  it('resolves a genuine tie to the earlier document position, not array order', () => {
    const block = 'ppp TARGET qqq';
    const fullText = `${block} between two identical blocks ${block}`;
    const sel = textSelector({ exact: 'TARGET', prefix: 'ppp ', suffix: ' qqq', occurrence: 0 });
    const start = fullText.indexOf('TARGET');
    expect(resolveSelector(fullText, sel)).toEqual({ start, end: start + 'TARGET'.length });
  });
});

describe('resolveSelector — combined out-of-range occurrence and scoring tie', () => {
  it('ignores the out-of-range occurrence AND resolves the tie among the remaining candidates to the earlier one', () => {
    const decoy = 'xxx TARGET yyy';
    const block = 'ppp TARGET qqq';
    const fullText = `${decoy} filler filler filler ${block} more filler ${block} end.`;
    const sel = textSelector({ exact: 'TARGET', prefix: 'ppp ', suffix: ' qqq', occurrence: 99 });
    const firstBlockStart = fullText.indexOf(block);
    const start = firstBlockStart + block.indexOf('TARGET');
    expect(resolveSelector(fullText, sel)).toEqual({ start, end: start + 'TARGET'.length });
  });
});

describe('resolveSelector — occurrence at the very start of the document', () => {
  it('clamps the prefix window at 0 instead of reading (or wrapping) past it', () => {
    // Pins the clamp on the prefix window: a negative slice start would mean "from the end" and score this
    // candidate against the document's tail. The match keeps its suffix; the decoy has both sides from a
    // disjoint alphabet, so it is a real mismatch and not a tie.
    const fullText = 'TARGET222222 filler filler completely unrelated padding text 000000TARGET333333';
    const sel = textSelector({ exact: 'TARGET', prefix: '111111', suffix: '222222', occurrence: 0 });
    const start = fullText.indexOf('TARGET');
    expect(start).toBe(0); // the real match sits flush against the start of the document
    const decoyStart = fullText.lastIndexOf('TARGET');
    expect(decoyStart).toBeGreaterThan(start);
    expect(resolveSelector(fullText, sel)).toEqual({ start, end: start + 'TARGET'.length });
  });
});

describe('resolveSelector — occurrence at the very end of the document', () => {
  it('clamps the suffix window at the document length instead of reading past it', () => {
    // The matching clamp at the document's end, with the same decoy technique.
    const fullText = '000000TARGET111111 filler filler completely unrelated padding text in between PREFIXTARGET';
    const sel = textSelector({ exact: 'TARGET', prefix: 'PREFIX', suffix: 'SUFFIX', occurrence: 0 });
    const decoyStart = fullText.indexOf('TARGET');
    const start = fullText.lastIndexOf('TARGET');
    expect(start + 'TARGET'.length).toBe(fullText.length); // the real match sits flush against EOF
    expect(start).toBeGreaterThan(decoyStart);
    expect(resolveSelector(fullText, sel)).toEqual({ start, end: start + 'TARGET'.length });
  });
});

describe('resolveSelector — many occurrences of a large quote (F1 perf bound)', () => {
  it('resolves the correct occurrence, quickly, for a 20 KB quote repeated 50 times', () => {
    // Scoring samples `exact`'s edges (`sampleEdges`), so cost does not grow with quote length. Pins that it is
    // fast AND still picks the true one of 50 near-identical candidates.
    const quote = 'Q'.repeat(20_000);
    const blockCount = 50;
    const targetIndex = 37;
    const blocks: string[] = [];
    for (let i = 0; i < blockCount; i++) {
      blocks.push(`PRE${i}--${quote}--POST${i}`);
    }
    const fullText = blocks.join(' filler filler filler ');
    const sel = textSelector({
      exact: quote,
      prefix: `PRE${targetIndex}--`,
      suffix: `--POST${targetIndex}`,
      occurrence: 0,
    });
    const targetBlock = `PRE${targetIndex}--${quote}--POST${targetIndex}`;
    const blockStart = fullText.indexOf(targetBlock);
    expect(blockStart).toBeGreaterThan(-1);
    const start = blockStart + `PRE${targetIndex}--`.length;

    // CPU time, never wall clock (test-suite-hygiene.md "Never assert on
    // wall-clock time") — a loaded machine must not make this flaky.
    const startedCpu = process.cpuUsage();
    const result = resolveSelector(fullText, sel);
    const usedCpu = process.cpuUsage(startedCpu);
    const cpuMs = (usedCpu.user + usedCpu.system) / 1000;

    // Generous on purpose: checks the bound works (unbounded Levenshtein takes seconds to minutes).
    expect(cpuMs).toBeLessThan(5_000);
    expect(result).toEqual({ start, end: start + quote.length });
  });
});

describe('resolveCellSelector', () => {
  it('reports detached when the cell key is not among the currently-present cells', () => {
    const sel: CellSelector = { type: 'CellSelector', cell: 'C4', sheet: 'Sheet1' };
    expect(resolveCellSelector(sel, new Set())).toBe('detached');
  });

  it('reports anchored when the cell key is present', () => {
    const sel: CellSelector = { type: 'CellSelector', cell: 'C4', sheet: 'Sheet1' };
    expect(resolveCellSelector(sel, new Set([cellSelectorKey(sel)]))).toBe('anchored');
  });

  it('a cell with no sheet name uses the bare cell reference as its key', () => {
    const sel: CellSelector = { type: 'CellSelector', cell: 'A1' };
    expect(resolveCellSelector(sel, new Set(['A1']))).toBe('anchored');
  });
});
