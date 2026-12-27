import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, it, expect } from 'vitest';

// Every test file is type-checked (tsconfig.tests.json): an excluded file hides type errors.
describe('the test type-check covers every test', () => {
  it('excludes no test file', () => {
    const text = readFileSync(join(__dirname, '..', 'tsconfig.tests.json'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    // MESH JOIN, temporary: the tests waiting on a later package, named in mesh-join-pending.json.
    const pending: string[] = JSON.parse(readFileSync(join(__dirname, 'mesh-join-pending.json'), 'utf8')).pendingTests;
    const excluded = (JSON.parse(text).exclude as string[]).filter((p) => (/(^|\/)tests?\//.test(p) || /\.test\.tsx?$/.test(p)) && !pending.includes(p));
    expect(excluded, 'fix the file\'s types instead of excluding it').toEqual([]);
  });

  // A narrowed `include` would hide files too.
  it('includes the whole test tree and the whole source tree', () => {
    const text = readFileSync(join(__dirname, '..', 'tsconfig.tests.json'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    const include = JSON.parse(text).include as string[];
    expect(include).toEqual(expect.arrayContaining(['tests/**/*', 'src/**/*']));
  });
});
