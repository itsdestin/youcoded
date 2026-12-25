// Files that are not UTF-8: never silently rewritten, and UTF-16 (Windows "Unicode") is readable.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ReadTool } from '../src/main/harness/tools/read';
import { WriteTool } from '../src/main/harness/tools/write';
import type { ToolContext } from '../src/main/harness/tools/types';

let dir: string;
let ctx: ToolContext;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enc-'));
  ctx = { cwd: dir, signal: new AbortController().signal, sessionId: 's', readRegistry: new Map(), todos: [] } as unknown as ToolContext;
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('non-UTF-8 files', () => {
  // "café,1" in Windows-1252: é is the single byte 0xE9.
  const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x2c, 0x31, 0x0a]);

  it('Read says the marks stand for bytes it could not read, and Write refuses to overwrite', async () => {
    fs.writeFileSync(path.join(dir, 'a.csv'), latin1);
    const r = await ReadTool.execute({ file_path: 'a.csv' }, ctx);
    expect(r.text).toMatch(/not UTF-8/);
    const w = await WriteTool.execute({ file_path: 'a.csv', content: 'caf\ufffd,2\n' }, ctx);
    expect(w.isError).toBe(true);
    expect(w.text).toMatch(/not valid UTF-8/);
    expect(fs.readFileSync(path.join(dir, 'a.csv'))).toEqual(latin1);
  });

  it.each([
    ['little', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('héllo\r\nworld\r\n', 'utf16le')])],
    ['big', Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from('héllo\r\nworld\r\n', 'utf16le').swap16()])],
  ])('reads a UTF-16 %s-endian text file and will not rewrite it as UTF-8', async (_order, bytes) => {
    fs.writeFileSync(path.join(dir, 'u.txt'), bytes);
    const r = await ReadTool.execute({ file_path: 'u.txt' }, ctx);
    expect(r.isError).toBeUndefined();
    expect(r.text).toContain('héllo');
    expect(r.text).toContain('world');
    expect(r.text).toMatch(/UTF-16/);
    const w = await WriteTool.execute({ file_path: 'u.txt', content: 'x' }, ctx);
    expect(w.isError).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'u.txt'))).toEqual(bytes);
  });

  it('a normal UTF-8 file with a BOM is read and written as before', async () => {
    fs.writeFileSync(path.join(dir, 'b.txt'), '\ufeffhé\n');
    const r = await ReadTool.execute({ file_path: 'b.txt' }, ctx);
    expect(r.text).not.toMatch(/UTF-/);
    expect((await WriteTool.execute({ file_path: 'b.txt', content: 'hé2\n' }, ctx)).isError).toBeUndefined();
  });
});
