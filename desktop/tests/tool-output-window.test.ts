import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { toolOutputScale } from '../src/main/harness/capability-profile';
import { UNKNOWN_CLOUD_WINDOW, UNKNOWN_LOCAL_WINDOW } from '../src/main/harness/compaction';
import { ReadTool } from '../src/main/harness/tools/read';
import { GrepTool } from '../src/main/harness/tools/grep';
import { GlobTool } from '../src/main/harness/tools/glob';
import { BashTool } from '../src/main/harness/tools/bash';
import type { ToolContext } from '../src/main/harness/tools/types';

// How much one Read, Grep, Glob or Bash may return follows the model's context window.

describe('toolOutputScale', () => {
  it.each([
    [8_192, 0.12],
    [32_768, 0.32768],
    [64_000, 0.64],
    [128_000, 1],
    [200_000, 1],
    [272_000, 1],
    [1_000_000, 2],
    [UNKNOWN_CLOUD_WINDOW, 1],
    [UNKNOWN_LOCAL_WINDOW, 0.32768],
  ])('a %i-token window → %f', (window, scale) => {
    expect(toolOutputScale(window)).toBeCloseTo(scale, 5);
  });

  it('an unknown window leaves the limits alone', () => {
    expect(toolOutputScale(null)).toBe(1);
    expect(toolOutputScale(undefined)).toBe(1);
  });
});

describe('tools under a window scale', () => {
  let dir: string;
  let ctx: ToolContext;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-window-'));
    ctx = { sessionId: 'tool-window', cwd: dir, signal: new AbortController().signal, readRegistry: new Map(), todos: [] };
    // ~200 KB of text in 2,000 lines, every line a match.
    fs.writeFileSync(path.join(dir, 'big.txt'), Array.from({ length: 2000 }, (_, i) => `match ${i} ${'x'.repeat(90)}`).join('\n'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const at = (outputScale?: number): ToolContext => ({ ...ctx, outputScale });

  it('Read returns less to a small model and more to a very large one', async () => {
    const [small, usual, large] = await Promise.all([0.12, 1, 2].map((s) => ReadTool.execute({ file_path: 'big.txt' }, at(s))));
    expect(small.text.length).toBeLessThan(6_500);
    expect(usual.text.length).toBeGreaterThan(48_000);
    expect(usual.text.length).toBeLessThan(50_500);
    expect(large.text.length).toBeGreaterThan(95_000);
    expect(small.text).toMatch(/~6 KB cap reached at line \d+; use offset=\d+ to continue/);
  });

  it('Grep shows fewer matches to a small model', async () => {
    const run = (s: number) => GrepTool.execute({ pattern: 'match', output_mode: 'content' }, at(s));
    expect((await run(1)).text).toContain('showing 100 matches');
    expect((await run(0.2)).text).toContain('showing 20 matches');
    expect((await run(2)).text).toContain('showing 200 matches');
  });

  it('Glob lists fewer files to a small model', async () => {
    for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(dir, `f${i}.log`), '');
    const small = await GlobTool.execute({ pattern: '*.log' }, at(0.12));
    expect(small.text).toContain('of 300 files');
    expect((await GlobTool.execute({ pattern: '*.log' }, at(1))).text).not.toContain('of 300 files');
  });

  it('Bash shows a shorter slice to a small model and a longer one to a large model', async () => {
    const run = async (s: number) => (await BashTool.execute({ command: 'for i in $(seq 1 150); do echo "line $i"; done' }, at(s))).text;
    expect(await run(1)).toContain('lines elided');
    expect(await run(0.2)).toMatch(/\d+ lines elided/);
    const large = await run(2);
    expect(large).not.toContain('elided');
    expect(large).toContain('line 75\n');
  });
});
