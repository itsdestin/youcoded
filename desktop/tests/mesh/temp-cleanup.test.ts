// A mesh test file must leave nothing behind in the temp folder, pass or fail (see tests/setup-mesh-temp-cleanup.ts for why).
// Each case runs one real mesh test file in a child vitest whose temp folder is a private, empty one, then counts what is left in it.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { tmp } from './helpers';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
// Measured on the slowest of the two on a quiet 32-core machine: 25 s for the child run; the budget is ten times that for a loaded one.
const CHILD_BUDGET_MS = 250_000;

/** Run `vitest run <file> [-t filter]` with TMPDIR pointing at `tmpDir`; resolves with the exit code. */
function runChild(file: string, tmpDir: string, filter?: string): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const args = [path.join(ROOT, 'node_modules', 'vitest', 'vitest.mjs'), 'run', file, ...(filter ? ['-t', filter] : [])];
    const p = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir }, stdio: 'ignore' });
    p.on('error', reject); p.on('close', resolve);
  });
}
/** What a run left in its temp folder (node's own compile cache is not a test's folder). */
const leftovers = (dir: string): string[] => fs.readdirSync(dir).filter((n) => !n.startsWith('node-compile-cache'));

describe('mesh test files remove their own temp folders', () => {
  // a file whose world makes a sibling folder next to a registered one (`<device folder>-empty`), and a file that makes folders with a direct mkdtempSync
  for (const [file, filter] of [['tests/mesh/replicator-catchup.test.ts', '100 chats of 30'], ['tests/mesh/fs-durable.test.ts', undefined]] as const) {
    it(`${file} leaves no entry in the temp folder`, async () => {
      const dir = tmp('temp-guard-');
      expect(await runChild(file, dir, filter), 'the child test run passed').toBe(0);
      expect(leftovers(dir)).toEqual([]);
    }, CHILD_BUDGET_MS);
  }
});
