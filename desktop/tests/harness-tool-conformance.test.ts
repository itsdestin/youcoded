// Conformance for the bounds contract: asserts properties, not prose. `bounds` is
// what the TOOL dropped; registry.ts's pipeline cap is a separate event, and when
// only it fires the model must still get advice, not a bare byte count.
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GrepTool } from '../src/main/harness/tools/grep';
import { GlobTool } from '../src/main/harness/tools/glob';
import { BashTool } from '../src/main/harness/tools/bash';
import { ReadTool } from '../src/main/harness/tools/read';
import type { ToolContext } from '../src/main/harness/tools/types';

// Every result produced in this file is recorded and checked once in the final
// `afterAll`, making "never the bare no-advice string" suite-wide.
const ALL_RESULTS: string[] = [];

// truncate.ts's no-advice fallback: no case here should ever produce it.
const BARE_NO_ADVICE = /\[output truncated: showing \d+ of \d+ chars\]/;

function assertAdviceNotBare(text: string) {
  expect(text).toContain('output truncated: showing');
  expect(text).not.toMatch(BARE_NO_ADVICE);
}

function makeCtx(cwd: string): ToolContext {
  return { sessionId: 'test', cwd, signal: new AbortController().signal, readRegistry: new Map(), todos: [] };
}

describe('pipeline cap fires with no tool-declared bounds, but advice still arrives', () => {
  let dir: string;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('content-mode Grep over 100 matches now self-bounds by match count, closing this gap at the SOURCE', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grep-maxlines-'));
        // 400 matches in one file: under Grep's retention window but over the pipeline
        // line cap. Grep's own match-count cap must declare the bounds.
    const lines = Array.from({ length: 400 }, (_, i) => `export const MATCH_${i} = ${i};`);
    fs.writeFileSync(path.join(dir, 'big.ts'), lines.join('\n') + '\n');
    const r = await GrepTool.execute({ pattern: 'MATCH', output_mode: 'content' }, makeCtx(dir));
    ALL_RESULTS.push(r.text);
    expect(r.bounds).toEqual({
      shown: 100,
      total: 400,
      unit: 'matches',
      moreHint: 'narrow the pattern, add a glob filter, or use output_mode: "count"',
    });
        // Real bounds take composeNotice's other branch, so assert that shape.
    expect(r.text).toMatch(/\[showing 100 of 400 matches — narrow the pattern/);
    expect(r.text).not.toMatch(BARE_NO_ADVICE);
    expect(r.text).toContain('narrow the pattern');
  });

  it('Glob capped by maxChars while hits.length <= RESULT_LIMIT still carries widening advice', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glob-maxchars-'));
    // Exactly 2,000 files == RESULT_LIMIT, so `hits.length > shown.length` is
    // false and Glob declares no bounds — but names long enough that the joined
    // path list exceeds caps.maxChars (30k) on sheer length alone.
    for (let i = 0; i < 2_000; i++) {
      fs.writeFileSync(path.join(dir, `moderately-long-filename-${String(i).padStart(4, '0')}.ts`), '');
    }
    const r = await GlobTool.execute({ pattern: '*.ts' }, makeCtx(dir));
    ALL_RESULTS.push(r.text);
    expect(r.bounds).toBeUndefined();
    assertAdviceNotBare(r.text);
    expect(r.text).toContain('narrow the glob pattern');
  }, 30_000);

    // Bash embeds cwd twice (reset notice and metadata) outside its own budget, so
    // a long root can push past the pipeline cap. Bash's small per-call cap bounds
    // the body first today; this guards against that cap being raised.
  it.skipIf(process.platform !== 'linux')(
    'Bash: the tightened ~4k cap makes Bash declare its own bounds on a 27k-char body, well before the doubled-root trailer could reach the pipeline cap',
    async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bash-longroot-'));
            // A real, deeply nested cwd (the trailer embeds ctx.cwd). Linux-only:
            // macOS and Windows path limits are too short.
      let root = dir;
      const seg = 'a'.repeat(200);
      while (root.length < 2_300) {
        const next = path.join(root, seg);
        fs.mkdirSync(next);
        root = next;
      }
      const ctx = makeCtx(root);
            // 27,000 chars of stdout; `cd /` trips the scope guard so the trailer is added.
      const r = await BashTool.execute(
        { command: `cd / && node -e "process.stdout.write('x'.repeat(27000))"` },
        ctx,
      );
      ALL_RESULTS.push(r.text);
      expect(r.text).toMatch(/Shell cwd was reset to/);
      expect(r.bounds).toEqual({
        shown: 4_000,
        total: 27_000,
        unit: 'chars',
        moreHint: expect.stringMatching(/\d+ lines? elided/),
      });
            // Bash declares its own bounds, so composeNotice takes the bounds branch.
      expect(r.text).toMatch(/\[showing 4000 of 27000 chars — \d+ lines? elided/);
      expect(r.text).not.toMatch(BARE_NO_ADVICE);
            // Well under the pipeline's 30,000-char cap, with margin.
      expect(r.text.length).toBeLessThan(15_000);
    },
    30_000,
  );
});

// Properties of the bounds contract (types.ts), so any tool is checked against
// the contract and not only the known failures above.
describe('bounds contract conformance', () => {
  let dir: string;
  let ctx: ToolContext;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conformance-'));
    ctx = { sessionId: 't', cwd: dir, signal: new AbortController().signal, readRegistry: new Map(), todos: [] };
  });
  // Fixtures live under os.tmpdir() only (never the repo) and are removed here
  // even when an assertion above threw, so a failing run can't leak a temp tree.
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('a declared total is never smaller than what was shown', async () => {
        // An unknown total is `null`, never an undercount.
    fs.writeFileSync(path.join(dir, 'f.txt'), Array.from({ length: 500 }, (_, i) => `l${i}`).join('\n'));
    const r = await ReadTool.execute({ file_path: 'f.txt', limit: 10 }, ctx);
    ALL_RESULTS.push(r.text);
    expect(r.bounds).toBeDefined();
    expect(r.bounds!.total).not.toBeNull();
    expect(r.bounds!.total as number).toBeGreaterThanOrEqual(r.bounds!.shown);
  });

  it('every declared moreHint is non-empty and names no parameter the tool lacks', async () => {
        // Glob takes only `pattern` and `path`: its advice must not mention offset/limit.
    for (let i = 0; i < 2_100; i++) fs.writeFileSync(path.join(dir, `g${i}.ts`), '');
    const r = await GlobTool.execute({ pattern: '*.ts' }, ctx);
    ALL_RESULTS.push(r.text);
    expect(r.bounds).toBeDefined();
    expect(r.bounds!.moreHint.trim().length).toBeGreaterThan(0);
    expect(r.bounds!.moreHint).not.toMatch(/\boffset\b|\blimit\b/);
  }, 60_000);

  it('no tool result ever contains the old shared advice string', async () => {
        // Un-truncated results must never mention offset/limit (a shared default hint
        // would show up here first).
    fs.writeFileSync(path.join(dir, 'x.txt'), 'hello');
    const results = [
      await ReadTool.execute({ file_path: 'x.txt' }, ctx),
      await GlobTool.execute({ pattern: '*.txt' }, ctx),
      await GrepTool.execute({ pattern: 'hello' }, ctx),
      await BashTool.execute({ command: 'echo hi' }, ctx),
    ];
    for (const r of results) {
      ALL_RESULTS.push(r.text);
      expect(r.text).not.toContain('offset/limit');
    }
  }, 30_000);

  it('a result that shows everything declares no bounds at all', async () => {
        // Nothing omitted: declaring bounds would invent a limitation.
    fs.writeFileSync(path.join(dir, 'small.txt'), 'one\ntwo');
    const r = await ReadTool.execute({ file_path: 'small.txt' }, ctx);
    ALL_RESULTS.push(r.text);
    expect(r.bounds).toBeUndefined();
  });
});

// A tool may never say something was omitted without saying how to get more.
// BARE_NO_ADVICE matches only the form with no " — <hint>".
afterAll(() => {
  // A suite that recorded nothing would make every assertion below vacuously
  // true — guard against a refactor accidentally routing results around
  // ALL_RESULTS.push and leaving this check checking an empty array.
  expect(ALL_RESULTS.length).toBeGreaterThan(0);
  for (const text of ALL_RESULTS) {
    expect(text).not.toMatch(BARE_NO_ADVICE);
  }
});
