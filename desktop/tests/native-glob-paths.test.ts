// Patterns a model writes that used to answer "No files matched" for files that exist.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GlobTool } from '../src/main/harness/tools/glob';
import type { ToolContext } from '../src/main/harness/tools/types';

let dir: string;
const ctx = () => ({ cwd: dir, signal: new AbortController().signal, sessionId: 's', readRegistry: new Map(), todos: [] }) as unknown as ToolContext;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glob-'));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'top.ts'), '');
  fs.writeFileSync(path.join(dir, 'src', 'in.ts'), '');
});
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('Glob paths', () => {
  it('a leading ./ means from the search folder', async () => {
    expect((await GlobTool.execute({ pattern: './src/*.ts' }, ctx())).text).toBe('src/in.ts');
    expect((await GlobTool.execute({ pattern: './*.ts' }, ctx())).text).toBe('top.ts');
  });

  it('a file given as the folder is said to be a file', async () => {
    const r = await GlobTool.execute({ pattern: '*.ts', path: 'top.ts' }, ctx());
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/is a file/);
  });

  it('a full-path pattern is refused with what to do instead', async () => {
    const r = await GlobTool.execute({ pattern: path.join(dir, 'src', '*.ts') }, ctx());
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Put the folder in `path`/);
  });
});
