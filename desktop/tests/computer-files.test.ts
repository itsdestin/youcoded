// The picker's folder reading (main/computer-files.ts) on real files. The phone's private list: phone-read-deny.test.ts.
import { afterAll, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listComputerFolder, searchComputerFiles } from '../src/main/computer-files';

let dir: string;
const put = (rel: string, ageMs = 0) => {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, 'x');
  const at = new Date(Date.now() - ageMs);
  fs.utimesSync(p, at, at);
};
beforeAll(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-picker-')));
  put('old.txt', 60_000); put('new.txt'); put('.hidden'); put('b/deep/Report [final].txt'); put('a/x'); put('node_modules/report.js'); put('reports/y');
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const names = (r: any) => r.entries.map((e: any) => e.name);

it('lists folders by name, then files newest first, without hidden ones', async () => {
  const r: any = await listComputerFolder(dir);
  expect(names(r)).toEqual(['a', 'b', 'node_modules', 'reports', 'new.txt', 'old.txt']);
  expect(r.entries[0]).toMatchObject({ isFolder: true, itemCount: 1 });
  expect(names(await listComputerFolder(dir, { foldersOnly: true }))).toEqual(['a', 'b', 'node_modules', 'reports']);
});
it('says why a folder cannot be listed', async () => {
  expect(await listComputerFolder(path.join(dir, 'nope'))).toEqual({ ok: false, error: 'not-found' });
  expect(await listComputerFolder(path.join(dir, 'new.txt'))).toEqual({ ok: false, error: 'not-a-folder' });
  expect(await listComputerFolder('relative')).toEqual({ ok: false, error: 'bad-request' });
});
it('search finds files and folders by any part of the name, any case, skipping node_modules', async () => {
  expect(names(await searchComputerFiles(dir, 'REPORT'))).toEqual(['reports', 'Report [final].txt']);
  expect(names(await searchComputerFiles(dir, 'report', { foldersOnly: true }))).toEqual(['reports']);
});
it('treats * and [ as ordinary letters', async () => {
  expect(names(await searchComputerFiles(dir, '[final]'))).toEqual(['Report [final].txt']);
  expect(names(await searchComputerFiles(dir, '*'))).toEqual([]);
});
