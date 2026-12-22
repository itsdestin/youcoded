// pages sharing task 12 (part 1): full, pinned restore points. The promises: a replaced program or helper
// comes back on Put back; data.json is never touched; pinned points sit outside the 40-version cap and are not
// evicted while an update waits for acceptance; a full store says so in plain words instead of dropping one.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PageVersions, MAX_VERSIONS, MAX_PINNED } from '../src/main/pages/page-versions';

let root: string; let pageDir: string; let versions: PageVersions;
const put = (rel: string, body: string) => fs.mkdir(path.dirname(path.join(pageDir, rel)), { recursive: true }).then(() => fs.writeFile(path.join(pageDir, rel), body));
const read = (rel: string) => fs.readFile(path.join(pageDir, rel), 'utf8');
const exists = (rel: string) => fs.stat(path.join(pageDir, rel)).then(() => true, () => false);
const manifest = (programs: string[]) => JSON.stringify({ name: 'Money', connections: [], programFiles: programs });
const mk = (byteCap?: number) => new PageVersions({ root: () => root, pageDir: async () => pageDir, byteCap });

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'pinned-'));
  pageDir = path.join(root, 'Pages', 'money');
  await fs.mkdir(pageDir, { recursive: true });
  await put('page.html', '<h1>v1</h1>'); await put('page.md', 'notes v1'); await put('run.mjs', 'run v1'); await put('helper.mjs', 'helper v1');
  await put('page.json', manifest(['run.mjs', 'helper.mjs']));
  await put('data.json', '{"data":{"mine":1}}');
  versions = mk();
});
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });

async function pin(label = 'before update') {
  const r = await versions.checkpoint('p', label, { full: true, pinned: true });
  if (!r.ok) throw new Error(r.message);
  return r.at;
}

describe('pinned full checkpoints: Put back brings everything of the package back', () => {
  it('restores a replaced program and helper, and removes one the update added', async () => {
    const at = await pin();
    await put('page.html', '<h1>v2</h1>'); await put('run.mjs', 'run v2'); await put('helper.mjs', 'helper v2'); await put('extra.mjs', 'new in v2');
    await put('page.json', manifest(['run.mjs', 'helper.mjs', 'extra.mjs']));
    expect(await versions.restorePinned('p', at)).toEqual({ ok: true });
    expect([await read('page.html'), await read('run.mjs'), await read('helper.mjs'), await read('page.md')]).toEqual(['<h1>v1</h1>', 'run v1', 'helper v1', 'notes v1']);
    expect(await read('page.json')).toBe(manifest(['run.mjs', 'helper.mjs']));
    expect(await exists('extra.mjs')).toBe(false);
  });

  it('never touches data.json, even when it changed after the checkpoint', async () => {
    const at = await pin();
    await put('data.json', '{"data":{"mine":2}}');
    await versions.restorePinned('p', at);
    expect(await read('data.json')).toBe('{"data":{"mine":2}}');
  });

  it('does not store data.json at all (the checkpoint holds the package set only)', async () => {
    await pin();
    const store = path.join(root, 'page-versions');
    const stored = await fs.readdir(store, { recursive: true });
    const text = (await Promise.all(stored.map((f) => fs.readFile(path.join(store, f)).catch(() => Buffer.alloc(0))))).map(String).join('');
    expect(text).not.toContain('"mine":1');
  });

  it('puts back a page.md the update removed, and removes none of the person\'s other files', async () => {
    const at = await pin();
    await fs.rm(path.join(pageDir, 'page.md')); await put('photo.png', 'not part of the package');
    await versions.restorePinned('p', at);
    expect(await read('page.md')).toBe('notes v1');
    expect(await exists('photo.png')).toBe(true);
  });

  it('says so when that restore point is gone', async () => {
    expect(await versions.restorePinned('p', 12345)).toMatchObject({ ok: false });
  });
});

describe('pinned checkpoints: caps and eviction', () => {
  it('sit outside the 40-version cap: 41 ordinary checkpoints do not remove a pinned one', async () => {
    const at = await pin();
    for (let i = 0; i < MAX_VERSIONS + 1; i++) { await put('page.html', `<h1>${i}</h1>`); await versions.checkpoint('p', `r${i}`); }
    expect((await versions.listPinned('p')).map((v) => v.at)).toEqual([at]);
  });

  it('keeps the newest five accepted points per page and drops older ones', async () => {
    const ats: number[] = [];
    for (let i = 0; i < MAX_PINNED + 2; i++) { await put('page.html', `<h1>${i}</h1>`); const at = await pin('p' + i); ats.push(at); await versions.acceptPinned('p', at); }
    expect((await versions.listPinned('p')).map((v) => v.at)).toEqual(ats.slice(-MAX_PINNED).reverse());
  });

  it('never evicts a point that is still waiting for the person to accept the result', async () => {
    const waiting = await pin('waiting');
    for (let i = 0; i < MAX_PINNED + 2; i++) { await put('page.html', `<h1>${i}</h1>`); const at = await pin('x' + i); await versions.acceptPinned('p', at); }
    expect((await versions.listPinned('p')).some((v) => v.at === waiting && v.awaiting)).toBe(true);
    await versions.acceptPinned('p', waiting);
    expect((await versions.listPinned('p')).length).toBeLessThanOrEqual(MAX_PINNED);
  });

  it('stores a file that did not change since the earlier checkpoint once, not twice', async () => {
    await pin('one');
    const size1 = await storeBytes();
    await put('page.html', '<h1>v2</h1>');
    await pin('two');
    const size2 = await storeBytes();
    // the second point adds only the changed page.html (and the tiny manifest), not a second copy of the programs
    expect(size2 - size1).toBeLessThan(size1);
  });

  it('refuses plainly when the store is full instead of dropping a restore point, and keeps the earlier one', async () => {
    const small = mk(2_000);
    const first = await small.checkpoint('p', 'one', { full: true, pinned: true });
    expect(first.ok).toBe(true);
    await put('page.html', '<h1>' + 'x'.repeat(5000) + '</h1>');
    const second = await small.checkpoint('p', 'two', { full: true, pinned: true });
    expect(second).toMatchObject({ ok: false, reason: 'BYTE_CAP' });
    expect((second as { message: string }).message).toMatch(/room|space|full/i);
    expect((await small.listPinned('p')).length).toBe(1);
  });

  it('forgetting a page removes its pinned points and the files nothing else uses', async () => {
    await pin();
    await versions.forget('p');
    expect(await versions.listPinned('p')).toEqual([]);
    expect(await storeBytes()).toBe(0);
  });
});

async function storeBytes(): Promise<number> {
  let n = 0;
  const walk = async (d: string) => { for (const e of await fs.readdir(d, { withFileTypes: true }).catch(() => [])) { const f = path.join(d, e.name); if (e.isDirectory()) await walk(f); else n += (await fs.stat(f)).size; } };
  await walk(path.join(root, 'page-versions'));
  return n;
}

describe('pinned checkpoints: another page\'s cleanup', () => {
  it('cannot delete the blobs of a restore point that is still being written', async () => {
    // two pages, so the per-page queue does not serialise them
    const dirs: Record<string, string> = { A: path.join(root, 'Pages', 'a'), B: path.join(root, 'Pages', 'b') };
    for (const [id, d] of Object.entries(dirs)) { await fs.mkdir(d, { recursive: true }); await fs.writeFile(path.join(d, 'page.html'), `<p>${id} my own changes</p>`); await fs.writeFile(path.join(d, 'page.json'), `{"name":"${id}"}`); }
    const v = new PageVersions({ root: () => root, pageDir: async (id) => dirs[id] ?? null });
    await v.checkpoint('A', 'before update', { full: true, pinned: true });
    // The moment between "blobs written" and "manifest written" for B: page A is forgotten right then, which runs the cleanup.
    const priv = v as unknown as { readPinned: (id: string) => Promise<unknown>; gcBlobs: () => Promise<void> };
    const real = priv.readPinned.bind(v); const realGc = priv.gcBlobs.bind(v);
    let cleaned = false; let fired: Promise<void> | null = null;
    priv.gcBlobs = async () => { await realGc(); cleaned = true; };
    priv.readPinned = async (id: string) => {
      if (id === 'B' && !fired) {
        fired = v.forget('A');
        // settle: give the cleanup every chance to run to its end now; with the store lock it must still be waiting.
        for (let i = 0; i < 400 && !cleaned; i++) await new Promise<void>((r) => setImmediate(r));
      }
      return real(id);
    };
    const b = await v.checkpoint('B', 'before update', { full: true, pinned: true });
    await fired;
    expect(b.ok).toBe(true);
    if (b.ok) expect(await v.restorePinned('B', b.at)).toEqual({ ok: true });
  });

  it('a restore point whose manifest names a blob by anything but a 64-letter hash is refused, not read', async () => {
    const at = await pin();
    const f = path.join(root, 'page-versions'); const hashDir = (await fs.readdir(f)).find((n) => n !== 'blobs')!;
    const mf = path.join(f, hashDir, 'pinned', `${at}.json`);
    const j = JSON.parse(await fs.readFile(mf, 'utf8')); j.files['page.html'] = '../../../../etc/passwd'; await fs.writeFile(mf, JSON.stringify(j));
    expect(await versions.restorePinned('p', at)).toEqual({ ok: false, message: 'That restore point is damaged.' });
  });
});
