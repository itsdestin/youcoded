// Tool-honesty pins: Grep's error advice, Grep/Glob path-format agreement,
// Grep's output caps and Glob's "newest first".
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { grepErrorMessage, GrepTool, filesAtMaxCount } from '../src/main/harness/tools/grep';
import { GlobTool } from '../src/main/harness/tools/glob';
import type { ToolContext } from '../src/main/harness/tools/types';

function makeCtx(cwd: string): ToolContext {
  return { sessionId: 'test', cwd, signal: new AbortController().signal, readRegistry: new Map(), todos: [] };
}

describe('grepErrorMessage', () => {
  const P = '/ws/youcoded/desktop/src/main';
  const CWD = '/ws';

  it('keeps regex advice when ripgrep actually reported a regex parse error', () => {
    const err = 'rg: regex parse error:\n  (?:ipcMain\\.handle(()\n                    ^\nerror: unclosed group';
    const out = grepErrorMessage(err, P, CWD);
    expect(out).toContain('unclosed group');
    expect(out).toContain('Check the regex syntax.');
  });

  it('names the path and workspace root when ripgrep reported a missing directory', () => {
    const err = `rg: ${P}: IO error for operation on ${P}: No such file or directory (os error 2)`;
    const out = grepErrorMessage(err, P, CWD);
    expect(out).toContain(P);
    expect(out).toContain(CWD);
    // The wrong path was the whole problem. Never send the model regex-hunting.
    expect(out).not.toContain('Check the regex syntax.');
  });

  it('offers NO advice when the failure matches neither shape', () => {
    const out = grepErrorMessage('rg: something entirely unexpected', P, CWD);
    expect(out).toContain('something entirely unexpected');
    expect(out).not.toContain('Check the regex syntax.');
    expect(out).not.toContain('does not exist');
  });

    // `--path-separator /` only rewrites rg's own stdout; paths built with Node's
    // `path` need normalizing too. A literal backslash input tests it on any OS.
  it('normalizes a backslash-separated path to forward slashes in the "does not exist" message', () => {
    const winP = 'C:\\ws\\youcoded\\desktop\\src\\main';
    const cwd = '/ws';
    const err = `rg: ${winP}: IO error for operation on ${winP}: No such file or directory (os error 2)`;
    const out = grepErrorMessage(err, winP, cwd);
    expect(out).toContain('C:/ws/youcoded/desktop/src/main');
    // The raw backslash-separated form must not survive verbatim.
    expect(out).not.toContain(winP);
  });
});

describe('Grep and Glob agree on path format', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grep-paths-'));
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const marker = 1;\n');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('Grep returns workspace-relative paths for targets inside the workspace', async () => {
    const r = await GrepTool.execute({ pattern: 'marker', output_mode: 'files_with_matches' }, makeCtx(dir));
        // Exact match: `toContain` would accept rg's "./" prefix.
    expect(r.text).toBe('src/a.ts');
    expect(r.text).not.toContain('./');
    expect(r.text).not.toContain(dir);
  });

  it('Glob returns the same shape for the same file', async () => {
    const r = await GlobTool.execute({ pattern: '**/*.ts' }, makeCtx(dir));
    expect(r.text).toContain('src/a.ts');
  });

  it('Glob returns absolute paths when the search root is outside the workspace, matching Grep', async () => {
        // A search root outside the workspace must give absolute, forward-slashed
        // paths, not root-relative ones that look like workspace files.
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'glob-workspace-'));
    try {
      const r = await GlobTool.execute({ pattern: '**/*.ts', path: dir }, makeCtx(workspace));
      expect(r.text).not.toContain('\\');
      expect(r.text.endsWith('/src/a.ts')).toBe(true);
      expect(r.text.startsWith(dir.replace(/\\/g, '/'))).toBe(true);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

    // Grep must agree with Glob on outside-workspace paths.
  it('Grep returns absolute paths when the search root is outside the workspace, matching Glob', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'grep-workspace-'));
    try {
      const r = await GrepTool.execute(
        { pattern: 'marker', output_mode: 'files_with_matches', path: dir },
        makeCtx(workspace),
      );
      expect(r.text).not.toContain('\\');
      expect(r.text.endsWith('/src/a.ts')).toBe(true);
      expect(r.text.startsWith(dir.replace(/\\/g, '/'))).toBe(true);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe('Grep declares no bounds when nothing was dropped', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grep-nodrop-'));
    fs.writeFileSync(path.join(dir, 'a.ts'), 'export const marker = 1;\n');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('a one-file, one-match search reports no bounds at all', async () => {
        // rg's trailing newline must not count as dropped output.
    const r = await GrepTool.execute({ pattern: 'marker', output_mode: 'content' }, makeCtx(dir));
    expect(r.bounds).toBeUndefined();
    expect(r.text).not.toContain('showing');
    expect(r.text).not.toContain('narrow the pattern');
  });
});

describe('Glob honesty on cancellation', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glob-cancel-'));
    for (let i = 0; i < 50; i++) fs.writeFileSync(path.join(dir, `f${i}.ts`), '');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('reports cancellation instead of a truncated partial list, matching Grep', async () => {
        // A cancelled walk must declare bounds, not pass as complete.
    const ac = new AbortController();
    ac.abort();
    const ctx: ToolContext = { sessionId: 'test', cwd: dir, signal: ac.signal, readRegistry: new Map(), todos: [] };
    const r = await GlobTool.execute({ pattern: '*.ts' }, ctx);
    expect(r.text).toBe('Canceled: the user interrupted this search.');
    expect(r.isError).toBe(true);
  });
});

describe('filesAtMaxCount', () => {
  it('names files whose count-mode tally sits exactly at the cap', () => {
    const out = 'src/a.ts:500\nsrc/b.ts:12\nsrc/c.ts:500\n';
    expect(filesAtMaxCount(out, 'count', 500)).toEqual(['src/a.ts', 'src/c.ts']);
  });

  it('names files with exactly maxCount returned lines in content mode', () => {
    const out = Array.from({ length: 500 }, (_, i) => `src/a.ts:${i + 1}:hit`).join('\n')
      + '\n' + Array.from({ length: 3 }, (_, i) => `src/b.ts:${i + 1}:hit`).join('\n');
    expect(filesAtMaxCount(out, 'content', 500)).toEqual(['src/a.ts']);
  });

  it('never reports a cap in files_with_matches mode, where -l stops at the first hit', () => {
    expect(filesAtMaxCount('src/a.ts\nsrc/b.ts\n', 'files_with_matches', 500)).toEqual([]);
  });

    // On a single-file target rg omits the filename column, so lines are
    // "N:text"; the cap must still be disclosed, naming that file.
  it('names the single file when content-mode output has no filename prefix (single-file target)', () => {
    const out = Array.from({ length: 500 }, (_, i) => `${i + 1}:hit`).join('\n');
    expect(filesAtMaxCount(out, 'content', 500, 'src/big-module.ts')).toEqual(['src/big-module.ts']);
  });
});

// Content-mode Grep caps by MATCH count, not chars/lines: its value is
// completeness of matches.
describe('Grep content mode: match-count cap', () => {
  let dir: string;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('caps content mode at 100 matches with an EXACT total when nothing else was dropped', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grep-matchcap-'));
        // Only the match cap trims this, so bounds.total is exact.
    const lines = Array.from({ length: 400 }, (_, i) => `export const MATCH_${i} = ${i};`);
    fs.writeFileSync(path.join(dir, 'big.ts'), lines.join('\n') + '\n');
    const r = await GrepTool.execute({ pattern: 'MATCH', output_mode: 'content' }, makeCtx(dir));
    expect(r.bounds).toEqual({
      shown: 100,
      total: 400,
      unit: 'matches',
      moreHint: 'narrow the pattern, add a glob filter, or use output_mode: "count"',
    });
    // House style: the notice names real numbers, not a vague "truncated".
    expect(r.text).toContain('showing 100 of 400 matches');
    expect(r.text).toContain('narrow the pattern');
    // Exactly 100 match lines actually present, not "up to" 100.
    const shownLines = r.text.split('\n').filter((l) => /^big\.ts:\d+:export const MATCH_/.test(l));
    expect(shownLines).toHaveLength(100);
  });

  it('reports an UNKNOWN total (never a false exact number) when ripgrep\'s own per-file cap also fired', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grep-matchcap-unknown-'));
        // rg's own --max-count stops first, so the true total is unknown: never
        // claim one.
    const lines = Array.from({ length: 600 }, (_, i) => `MATCH line ${i}`);
    fs.writeFileSync(path.join(dir, 'single.ts'), lines.join('\n') + '\n');
    const r = await GrepTool.execute({ pattern: 'MATCH', path: 'single.ts', output_mode: 'content' }, makeCtx(dir));
    expect(r.bounds?.unit).toBe('matches');
    expect(r.bounds?.shown).toBe(100);
    expect(r.bounds?.total).toBeNull();
    expect(r.text).toContain('more may exist — exact total unknown');
    // The pre-existing per-file cap disclosure (filesAtMaxCount) must still
    // fire independently of our new cap — preserved behavior, not replaced.
    expect(r.text).toContain('Note:');
    expect(r.text).toContain('single.ts');
  });

  it('never truncates a KEPT match\'s context, even when -C multiplies volume enough to trip the line-safety margin first', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grep-matchcap-context-'));
        // With -C 5 the line safety margin bites before 100 matches; the last match
        // shown must still have its full trailing context.
    const C = 5;
    const NUM_MATCHES = 60;
    const GAP = 40;
    const fixtureLines: string[] = [];
    for (let i = 0; i < NUM_MATCHES; i++) {
      for (let b = C; b >= 1; b--) fixtureLines.push(`before_${i}_${b}`);
      fixtureLines.push(`MATCH_${i}`);
      for (let a = 1; a <= C; a++) fixtureLines.push(`after_${i}_${a}`);
      for (let g = 0; g < GAP; g++) fixtureLines.push(`filler_${i}_${g}`);
    }
    fs.writeFileSync(path.join(dir, 'spaced.txt'), fixtureLines.join('\n') + '\n');
    const r = await GrepTool.execute({ pattern: 'MATCH_', output_mode: 'content', '-C': C }, makeCtx(dir));

    const shownIndices = [...r.text.matchAll(/MATCH_(\d+)/g)].map((m) => Number(m[1]));
    expect(shownIndices.length).toBeGreaterThan(0);
    const shownCount = shownIndices.length;

    // The line-safety margin (not the 100-match cap) is what stopped this run.
    expect(shownCount).toBeLessThan(100);
    expect(shownCount).toBeLessThan(NUM_MATCHES);
    expect(r.bounds?.shown).toBe(shownCount);
        // Neither the per-file cap nor the buffer dropped anything, so the total is exact.
    expect(r.bounds?.total).toBe(NUM_MATCHES);

    // The defining assertion: the LAST shown match's full trailing context
    // (all the way out to `after_<idx>_<C>`) is present...
    expect(r.text).toContain(`after_${shownCount - 1}_${C}`);
    // ...and the FIRST match past the cutoff is entirely absent — the cut
    // landed cleanly at a group boundary, not mid-block.
    expect(r.text).not.toContain(`MATCH_${shownCount}`);
  });

  it('leaves files_with_matches uncapped (path lists are cheap — per the prior-art doc)', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grep-matchcap-fwm-'));
    for (let i = 0; i < 150; i++) fs.writeFileSync(path.join(dir, `f${i}.ts`), 'export const MATCH = 1;\n');
    const r = await GrepTool.execute({ pattern: 'MATCH', output_mode: 'files_with_matches' }, makeCtx(dir));
    expect(r.bounds).toBeUndefined();
    expect(r.text.split('\n').filter(Boolean)).toHaveLength(150);
  });
});

describe('Glob completeness', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glob-cap-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('returns the genuinely newest N when it caps, not an arbitrary N', async () => {
        // The newest file is one the walk reaches late: results must be sorted before
        // the hit cap, or "newest first" is false.
    fs.mkdirSync(path.join(dir, 'a'));
    fs.mkdirSync(path.join(dir, 'z'));
    for (let i = 0; i < 2_050; i++) fs.writeFileSync(path.join(dir, 'a', `f${i}.ts`), '');
    const newest = path.join(dir, 'z', 'newest.ts');
    fs.writeFileSync(newest, '');
    fs.utimesSync(newest, new Date(), new Date(Date.now() + 60_000));

    const r = await GlobTool.execute({ pattern: '**/*.ts' }, makeCtx(dir));
    expect(r.text.split('\n')[0]).toBe('z/newest.ts');
  }, 60_000);

  it('declares how many files it withheld', async () => {
    for (let i = 0; i < 2_050; i++) fs.writeFileSync(path.join(dir, `f${i}.ts`), '');
    const r = await GlobTool.execute({ pattern: '*.ts' }, makeCtx(dir));
    expect(r.bounds?.unit).toBe('files');
    expect(r.bounds?.shown).toBe(2_000);
    expect(r.bounds?.total).toBe(2_050);
  }, 60_000);
});
