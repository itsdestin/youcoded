// Source-scanning guard: pty-worker.js passes its environment on unchanged, so every file in src/main that starts it must filter the
// environment with withoutInheritedSession. A start that forgets brings back the empty chat view (a nested Claude session writes no
// transcript) with no error anywhere.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const MAIN = path.join(__dirname, '..', 'src', 'main');

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sourceFiles(path.join(dir, e.name)) : /\.(ts|js)$/.test(e.name) ? [path.join(dir, e.name)] : []);
}
// Comments removed so a mention in prose is not taken for a start.
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

/** Files (relative to src/main) that name pty-worker.js in code but never call withoutInheritedSession. */
function startsWithoutFilter(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([, src]) => { const code = stripComments(src); return code.includes('pty-worker.js') && !/\bwithoutInheritedSession\(/.test(code); })
    .map(([f]) => f);
}

describe('every start of pty-worker.js filters the inherited session', () => {
  it('src/main files that start the worker call withoutInheritedSession', () => {
    const files: Record<string, string> = {};
    for (const f of sourceFiles(MAIN)) files[path.relative(MAIN, f)] = fs.readFileSync(f, 'utf8');
    expect(startsWithoutFilter(files)).toEqual([]);
  });
  it('the scan does find a start that forgets it, and accepts one that does not', () => {
    const bad = "const w = path.join(__dirname, 'pty-worker.js'); fork(w, [], { env: process.env });";
    expect(startsWithoutFilter({ 'x.ts': bad })).toEqual(['x.ts']);
    expect(startsWithoutFilter({ 'x.ts': bad + ' // withoutInheritedSession(' })).toEqual(['x.ts']);
    expect(startsWithoutFilter({ 'x.ts': bad.replace('process.env', 'withoutInheritedSession(process.env)') })).toEqual([]);
  });
});
