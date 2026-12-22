// A mesh test file must leave nothing behind in the temp folder, pass or fail (see tests/setup-mesh-temp-cleanup.ts for why).
// Each case runs one real mesh test file in a child vitest whose temp folder is a private, empty one, then counts what is left in it.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { tmp } from './helpers';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
// Measured on the slowest of the two: about 20 s for the child run with the computer at load 77 (2026-12-22); the budget is over ten times that.
const CHILD_BUDGET_MS = 250_000;

/** Run `vitest run <file> [-t filter]` with TMPDIR pointing at `tmpDir`; resolves with the exit code.
 *  WHY the own deadline and the output tail (03:06 full-suite run: this case hit its 250 s limit on a machine at load 88, and nothing said whether the child was slow or stuck;
 *  alone the child takes ~15 s): when the child outlives `deadlineMs` its whole process group is killed (no orphan keeps running after the test is reported failed) and
 *  the failure carries the last of the child's own output, so "slow" and "stuck" can be told apart from the report alone. */
function runChild(file: string, tmpDir: string, filter?: string, deadlineMs = CHILD_BUDGET_MS - 10_000): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const args = [path.join(ROOT, 'node_modules', 'vitest', 'vitest.mjs'), 'run', file, ...(filter ? ['-t', filter] : [])];
    const p = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let tail = '';
    const keep = (b: Buffer): void => { tail = (tail + b.toString()).slice(-3000); };
    p.stdout?.on('data', keep); p.stderr?.on('data', keep);
    const timer = setTimeout(() => {
      try { process.kill(-p.pid!, 'SIGKILL'); } catch { /* benign: the child group already ended on its own between the deadline and the kill */ }
      reject(new Error(`the child vitest run of ${file} was still going after ${deadlineMs} ms and was killed; the last of its output:\n${tail}`));
    }, deadlineMs);
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => { clearTimeout(timer); resolve(code); });
  });
}
/** What a run left in its temp folder (node's own compile cache is not a test's folder). */
const leftovers = (dir: string): string[] => fs.readdirSync(dir).filter((n) => !n.startsWith('node-compile-cache'));

describe('mesh test files remove their own temp folders', () => {
  // a file whose world makes a sibling folder next to a registered one (`<device folder>-empty`), and a file that makes folders with a direct mkdtempSync
  // WHY this case of the replicator file: any one that makes the sibling folder proves the point, and this one takes half as long as the hundred-chat
  // catch-up, which was still going at the 240 s limit inside the full run.
  for (const [file, filter] of [['tests/mesh/replicator-catchup.test.ts', 'a live line goes ahead'], ['tests/mesh/fs-durable.test.ts', undefined]] as const) {
    it(`${file} leaves no entry in the temp folder`, async () => {
      const dir = tmp('temp-guard-');
      expect(await runChild(file, dir, filter), 'the child test run passed').toBe(0);
      expect(leftovers(dir)).toEqual([]);
    }, CHILD_BUDGET_MS);
  }
});
