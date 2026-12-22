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

  it('drops all copies and re-derives the content id when none matches the files, keeping where the page came from', async () => {
    await put('record.json', rec('sha256:a', { origin: 'link', source: { kind: 'file' } }));
    await put(copyName, rec('sha256:b'));
    const r = await resolveRecord(dir, 'sha256:files', { packageId: 'money-3f9a2c' });
    expect(r.status).toBe('rederived');
    // Review 1 #2/#13: a stranger's page must not turn into "mine" because two computers disagreed.
    expect(r.record).toMatchObject({ origin: 'link', source: { kind: 'file' }, contentId: 'sha256:files', packageId: 'money-3f9a2c' });
    expect((await fs.readdir(path.join(dir, '.share')))).toEqual(['record.json']);
  });

  it('a plain own page with two disagreeing copies is re-derived as local', async () => {
    await put('record.json', rec('sha256:a'));
    await put(copyName, rec('sha256:b'));
    const r = await resolveRecord(dir, 'sha256:files', { packageId: 'money-3f9a2c' });
    expect(r.record).toMatchObject({ origin: 'local', source: null, contentId: 'sha256:files' });
  });

  // Review 1 finding 6a: the only valid record may be a conflict copy.
  it('a single valid conflict copy beside a truncated record.json is written as record.json, not deleted', async () => {
    await fs.mkdir(path.join(dir, '.share'), { recursive: true });
    await fs.writeFile(path.join(dir, '.share', 'record.json'), '{"v":1,"packageId":"mon'); // half-synced
    await put(copyName, rec('sha256:a', { share: { version: 2, lastContentId: 'sha256:a', mode: 'link', link: { gistId: 'g'.repeat(32), url: 'https://gist.github.com/sam/x' } } }));
    const r = await resolveRecord(dir, 'sha256:a', { packageId: 'p' });
    expect(r.record?.share?.version).toBe(2);
    expect((await readRecord(dir))?.share?.link?.gistId).toBe('g'.repeat(32));
  });
  it('a conflict copy that cannot be parsed is left alone (it may be mid-sync), and never deleted', async () => {
    await put('record.json', rec('sha256:a'));
    await fs.writeFile(path.join(dir, '.share', copyName), '{"v":1,"pack');
    await resolveRecord(dir, 'sha256:a', { packageId: 'p' });
    expect(await fs.readdir(path.join(dir, '.share'))).toContain(copyName);
  });
  it('after resolving, a valid record exists on disk in every case with at least one valid candidate', async () => {
    await put(copyName, rec('sha256:z'));
    const r = await resolveRecord(dir, 'sha256:other', { packageId: 'p' });
    expect(r.record).not.toBeNull();
    expect(await readRecord(dir)).not.toBeNull();
  });

  // Review 1 finding 6b: re-deriving must not throw away the sharer's link.
  it('when none matches, the gist link, the history and the larger version survive', async () => {
    await put('record.json', rec('sha256:a', { share: { version: 2, lastContentId: 'sha256:a', mode: 'link', history: { 'sha256:a': 2, 'sha256:o': 1 }, link: { gistId: 'a'.repeat(32), url: 'https://gist.github.com/sam/aaa' } } }));
    await put(copyName, rec('sha256:b', { share: { version: 3, lastContentId: 'sha256:b', mode: 'link', history: { 'sha256:b': 3, 'sha256:a': 2 }, link: { gistId: 'a'.repeat(32), url: 'https://gist.github.com/sam/aaa' } } }));
    const r = await resolveRecord(dir, 'sha256:files', { packageId: 'p' });
    expect(r.status).toBe('rederived');
    expect(r.record?.share?.link?.gistId).toBe('a'.repeat(32));
    expect(r.record?.share?.version).toBe(3);
    expect(r.record?.share?.history).toMatchObject({ 'sha256:a': 2, 'sha256:b': 3, 'sha256:o': 1 });
    // so the next Share is version 4 on the SAME link, not a restart at 1
    expect(nextShareVersion(r.record!.share, 'sha256:new').version).toBe(4);
  });
  it('a synced record whose history holds a non-number is cleaned, so the counter is never NaN', async () => {
    await put('record.json', rec('sha256:a', { share: { version: 2, lastContentId: 'sha256:a', mode: 'link', history: { 'sha256:a': 2, 'sha256:bad': 'x' as any, 'sha256:neg': -4 as any } } }));
    const r = await resolveRecord(dir, 'sha256:a', { packageId: 'p' });
    expect(nextShareVersion(r.record!.share, 'sha256:new').version).toBe(3);
    expect(Number.isNaN(nextShareVersion({ version: 1, lastContentId: 'a', mode: 'link', history: { a: 'x' as any } }, 'b').version)).toBe(false);
  });

  it('never drops a single record because it differs (the copy was only changed)', async () => {
    await put('record.json', rec('sha256:a', { share: { version: 2, lastContentId: 'sha256:a', mode: 'link' } }));
    const r = await resolveRecord(dir, 'sha256:edited', { packageId: 'p' });
    expect(r.status).toBe('differ');
    expect(r.record?.share?.version).toBe(2);
  });
});
