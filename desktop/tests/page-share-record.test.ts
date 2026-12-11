// pages sharing task 5: the share record and the sharer's version counter.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readRecord, writeRecord, writeFilesThenRecord, nextShareVersion, resolveRecord, absolutePathIn, type ShareRecord, type ShareState } from '../src/main/pages/sharing/share-record';

let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'share-record-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
const rec = (contentId: string, extra: Partial<ShareRecord> = {}): ShareRecord => ({ v: 1, packageId: 'money-3f9a2c', origin: 'local', source: null, contentId, ...extra });

describe('share version counter', () => {
  const share = (version: number, last: string, history?: Record<string, number>): ShareState => ({ version, lastContentId: last, mode: 'link', ...(history ? { history } : {}) });

  it('starts at 1 the first time', () => expect(nextShareVersion(undefined, 'sha256:a').version).toBe(1));

  it('keeps the number when saving twice without changing anything', () => {
    expect(nextShareVersion(share(3, 'sha256:a'), 'sha256:a').version).toBe(3);
  });

  it('adds one when the content changed', () => {
    expect(nextShareVersion(share(3, 'sha256:a'), 'sha256:b').version).toBe(4);
  });

  it('gives a reverted page its old number back, and never reuses a number for new content', () => {
    let s = nextShareVersion(undefined, 'A');                    // 1
    s = nextShareVersion({ ...share(1, 'A'), history: s.history }, 'B');   // 2
    expect(s.version).toBe(2);
    const back = nextShareVersion({ ...share(2, 'B'), history: s.history }, 'A');
    expect(back.version).toBe(1);
    const next = nextShareVersion({ ...share(1, 'A'), history: back.history }, 'C');
    expect(next.version).toBe(3);
  });

  it('copes with a record from before history existed', () => {
    expect(nextShareVersion(share(5, 'sha256:z'), 'sha256:z').version).toBe(5);
  });
});

describe('share record file', () => {
  it('round trips and lives in .share/record.json', async () => {
    await writeRecord(dir, rec('sha256:a', { share: { version: 1, lastContentId: 'sha256:a', mode: 'link', link: { gistId: 'abc', url: 'https://gist.github.com/sam/abc' } } }));
    expect(await readRecord(dir)).toMatchObject({ contentId: 'sha256:a', share: { link: { gistId: 'abc' } } });
    await expect(fs.stat(path.join(dir, '.share', 'record.json'))).resolves.toBeTruthy();
  });

  it('refuses to write an absolute path (Linux, Windows, UNC, home)', async () => {
    for (const p of ['/home/sam/x', 'C:\\Users\\Sam\\x', '\\\\server\\share', '~/Docs/x']) {
      await expect(writeRecord(dir, rec('sha256:a', { source: { kind: 'plugin', pluginId: 'x', part: p } }))).rejects.toThrow(/absolute path/);
    }
  });

  it('accepts links (urls are not paths)', () => {
    expect(absolutePathIn({ url: 'https://gist.github.com/sam/abc', n: 5 })).toBeNull();
  });

  it('returns null for a missing or damaged record', async () => {
    expect(await readRecord(dir)).toBeNull();
    await fs.mkdir(path.join(dir, '.share'));
    await fs.writeFile(path.join(dir, '.share', 'record.json'), '{not json');
    expect(await readRecord(dir)).toBeNull();
  });
});

describe('record-last rule', () => {
  it('writes the record only after every file change succeeded', async () => {
    await expect(writeFilesThenRecord(dir, async () => { throw new Error('disk full'); }, rec('sha256:new'))).rejects.toThrow('disk full');
    expect(await readRecord(dir)).toBeNull();
    const order: string[] = [];
    await writeFilesThenRecord(dir, async () => { order.push('files'); }, rec('sha256:new'));
    order.push('record-exists:' + ((await readRecord(dir)) !== null));
    expect(order).toEqual(['files', 'record-exists:true']);
  });
});

describe('record conflict copies', () => {
  const copyName = 'record (from Laptop, 2026-12-10).json';
  const put = async (name: string, r: ShareRecord) => { await fs.mkdir(path.join(dir, '.share'), { recursive: true }); await fs.writeFile(path.join(dir, '.share', name), JSON.stringify(r)); };

  it('reports no record, an agreeing record, and a record that differs from the files', async () => {
    expect((await resolveRecord(dir, 'sha256:a', { packageId: 'p' })).status).toBe('none');
    await put('record.json', rec('sha256:a'));
    expect((await resolveRecord(dir, 'sha256:a', { packageId: 'p' })).status).toBe('agree');
    expect((await resolveRecord(dir, 'sha256:other', { packageId: 'p' })).status).toBe('differ');
  });

  it('treats the pending update\'s content id as matching the files', async () => {
    await put('record.json', rec('sha256:old', { pending: { contentId: 'sha256:new', checkpointAt: 'x' } }));
    expect((await resolveRecord(dir, 'sha256:new', { packageId: 'p' })).status).toBe('agree');
  });

  it('keeps the copy whose content id matches the files and removes the other', async () => {
    await put('record.json', rec('sha256:stale'));
    await put(copyName, rec('sha256:files', { dismissed: 'sha256:x' }));
    const r = await resolveRecord(dir, 'sha256:files', { packageId: 'p' });
    expect(r.status).toBe('agree');
    expect(r.record?.dismissed).toBe('sha256:x');
    expect((await readRecord(dir))?.contentId).toBe('sha256:files');
    expect((await fs.readdir(path.join(dir, '.share'))).filter((n) => n.startsWith('record (from'))).toEqual([]);
  });

  it('drops all copies and re-derives a local record when none matches the files', async () => {
    await put('record.json', rec('sha256:a', { origin: 'link', source: { kind: 'file' } }));
    await put(copyName, rec('sha256:b'));
    const r = await resolveRecord(dir, 'sha256:files', { packageId: 'money-3f9a2c' });
    expect(r.status).toBe('rederived');
    expect(r.record).toMatchObject({ origin: 'local', source: null, contentId: 'sha256:files', packageId: 'money-3f9a2c' });
    expect((await fs.readdir(path.join(dir, '.share')))).toEqual(['record.json']);
  });

  it('never drops a single record because it differs (the copy was only changed)', async () => {
    await put('record.json', rec('sha256:a', { share: { version: 2, lastContentId: 'sha256:a', mode: 'link' } }));
    const r = await resolveRecord(dir, 'sha256:edited', { packageId: 'p' });
    expect(r.status).toBe('differ');
    expect(r.record?.share?.version).toBe(2);
  });
});
