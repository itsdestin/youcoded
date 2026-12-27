import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { __holdFoldersForTest, ownWrite, recheckAll, stopAll, watchPath, WatchCounts, type WatchKind } from '../src/main/watch-hub';

const fsp = fs.promises;
// settle: longer than the quiet wait and the look after it, for proving that nothing is reported.
const SETTLE_MS = 900;
const settle = () => new Promise((r) => setTimeout(r, SETTLE_MS));

const roots: string[] = [];
/** A folder of the test's own, so tests that only wait can wait side by side. */
async function place() {
  const root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'ycd-hub-')));
  roots.push(root);
  return (...p: string[]) => path.join(root, ...p);
}
/** Written long enough ago that starting to watch it is not itself news. */
async function old(file: string, text = 'one'): Promise<string> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, text);
  const then = new Date(Date.now() - 60_000);
  await fsp.utimes(file, then, then);
  return file;
}
async function watching(target: string, kind: WatchKind) {
  const heard: boolean[] = [];
  const stop = watchPath(target, kind, ({ gone }) => heard.push(gone));
  await settle(); // the first look, and the one after macOS and Windows have really started
  heard.length = 0;
  return { heard, stop };
}
const changed = (heard: boolean[]) => vi.waitFor(() => expect(heard).toContain(false));

afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => {
  stopAll();
  __holdFoldersForTest(process.platform !== 'win32');
  await Promise.all(roots.map((r) => fsp.rm(r, { recursive: true, force: true, maxRetries: 5 })));
});

// Windows never holds a folder open, so the second way is what runs there.
describe.each([['told by the system', true], ['looking every two seconds', false]])('watching, %s', (_name, holds) => {
  beforeAll(() => __holdFoldersForTest(holds && process.platform !== 'win32'));
  afterAll(() => __holdFoldersForTest(process.platform !== 'win32'));

  it.concurrent('hears an edit, a save that swaps in a new file, and a file that comes back after being deleted', async () => {
    const at = await place();
    const file = await old(at('.hidden/node_modules/a/b/c/d/e/open.md'));
    const { heard } = await watching(file, 'file');
    await fsp.writeFile(file, 'two');
    await changed(heard);
    heard.length = 0;
    await fsp.writeFile(`${file}.new`, 'six');
    await fsp.rename(`${file}.new`, file);
    await changed(heard);
    heard.length = 0;
    await fsp.rm(file);
    await vi.waitFor(() => expect(heard).toEqual([true]));
    await fsp.writeFile(file, 'back');
    await changed(heard);
  });

  it.concurrent('hears a file again after its whole folder was deleted and made again', async () => {
    const at = await place();
    const file = await old(at('docs/open.md'));
    const { heard } = await watching(file, 'file');
    await fsp.rm(at('docs'), { recursive: true });
    await vi.waitFor(() => expect(heard).toEqual([true]));
    await old(file, 'made again');
    await changed(heard);
    heard.length = 0;
    await fsp.writeFile(file, 'and edited');
    await changed(heard);
  });

  it.concurrent('hears a file whose folder does not exist yet', async () => {
    const at = await place();
    const { heard } = await watching(at('comments/docs/first.json'), 'file');
    await old(at('comments/docs/first.json'));
    await changed(heard);
  });
});

describe('what counts as a change', () => {
  it.concurrent('says nothing when copies that share a file on disk are deleted', async () => {
    const at = await place();
    for (let i = 0; i < 300; i++) await old(at('shown', `f${i}`));
    await fsp.mkdir(at('copy'));
    for (let i = 0; i < 300; i++) await fsp.link(at('shown', `f${i}`), at('copy', `f${i}`));
    const folder = await watching(at('shown'), 'folder');
    const file = await watching(at('shown/f7'), 'file');
    await fsp.rm(at('copy'), { recursive: true });
    await settle();
    expect(folder.heard).toEqual([]);
    expect(file.heard).toEqual([]);
  });

  it.concurrent('never calls a file gone when a program deletes it and puts a new one there', async () => {
    const at = await place();
    const file = await old(at('open.md'));
    const { heard } = await watching(file, 'file');
    for (let i = 0; i < 5; i++) { await fsp.rm(file); await fsp.writeFile(file, `save ${i}`); }
    await changed(heard);
    await settle();
    expect(heard).not.toContain(true);
  });

  it('does not look at the open file while thousands of others are unpacked beside it', async () => {
    const at = await place();
    const file = await old(at('open.md'));
    const { heard } = await watching(file, 'file');
    const stat = vi.spyOn(fs.promises, 'stat');
    for (let i = 0; i < 5_000; i++) await fsp.writeFile(at(`other-${i}`), 'x');
    await settle();
    expect(heard).toEqual([]);
    // Where nothing announces changes, a few timed looks are the whole cost.
    expect(stat.mock.calls.length).toBeLessThan(30);
  });

  it.concurrent('refreshes a folder for names that appear in it, not for edits, and for names one level down', async () => {
    const at = await place();
    await old(at('list/a.md')); await old(at('list/sub/one.md'));
    const { heard } = await watching(at('list'), 'folder');
    await fsp.writeFile(at('list/a.md'), 'edited');
    await fsp.writeFile(at('list/half.tmp'), 'half-written');
    await settle();
    expect(heard).toEqual([]);
    await fsp.writeFile(at('list/yarn.lock'), 'a real file');
    await changed(heard);
    await settle();
    heard.length = 0;
    await fsp.writeFile(at('list/sub/two.md'), 'x');
    await changed(heard); // no event says so, so this is the timed look
  });

  it.concurrent('reports a file that was still being written when the screen opened it', async () => {
    const at = await place();
    await fsp.writeFile(at('new.md'), 'half');
    const heard: boolean[] = [];
    watchPath(at('new.md'), 'file', ({ gone }) => heard.push(gone));
    await changed(heard);
  });

  it.concurrent('reports a file that is written in pieces once, when it is whole', async () => {
    const at = await place();
    const file = await old(at('download.pdf'));
    const { heard } = await watching(file, 'file');
    for (let i = 0; i < 12; i++) {
      await fsp.appendFile(file, 'more');
      await new Promise((r) => setTimeout(r, 250));
      expect(heard).toEqual([]);
    }
    await changed(heard);
    expect(heard).toEqual([false]);
  });

  it.concurrent('is not disturbed by what the app and git keep in dot folders', async () => {
    const at = await place();
    await old(at('.youcoded/artifacts.json')); await old(at('shown/a.md'));
    const { heard } = await watching(at(), 'folder');
    await fsp.writeFile(at('.youcoded/new.json'), 'x');
    await fsp.writeFile(at('nudge.tmp'), 'x');
    recheckAll();
    await settle();
    expect(heard).toEqual([]);
  });

  it.concurrent('keeps hearing a folder that was deleted and made again at once', async () => {
    const at = await place();
    await old(at('docs/a.md'));
    const { heard } = await watching(at('docs'), 'folder');
    await fsp.rm(at('docs'), { recursive: true });
    await fsp.mkdir(at('docs'));
    await changed(heard);
    await settle();
    heard.length = 0;
    await fsp.writeFile(at('docs/b.md'), 'x');
    await changed(heard);
  });

  it('leaves a file alone once closed, even while it is being written', async () => {
    const at = await place();
    const file = await old(at('growing.log'));
    const { stop } = await watching(file, 'file');
    await fsp.appendFile(file, 'more');
    await new Promise((r) => setTimeout(r, 350)); // the first look has seen it, and waits to see it hold still
    stop();
    const stat = vi.spyOn(fs.promises, 'stat');
    await fsp.appendFile(file, 'more');
    await settle();
    expect(stat).not.toHaveBeenCalled();
  });

  it('still refreshes when the system refuses the watch', async () => {
    const at = await place();
    vi.spyOn(fs, 'watch').mockImplementation(() => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); });
    const file = await old(at('open.md'));
    const { heard } = await watching(file, 'file');
    await fsp.writeFile(file, 'two');
    await changed(heard);
  });

  it.concurrent('stops at once when the last screen leaves, and not before', async () => {
    const at = await place();
    const file = await old(at('open.md'));
    const a = await watching(file, 'file');
    const b = await watching(file, 'file');
    a.stop();
    await fsp.writeFile(file, 'two');
    await changed(b.heard);
    b.stop();
    b.heard.length = 0;
    await fsp.writeFile(file, 'three');
    await settle();
    expect([...a.heard, ...b.heard]).toEqual([]);
  });
});

describe('the app saving a file it is showing', () => {
  it.concurrent('is not news, however slow the save, and the next edit by someone else is', async () => {
    const at = await place();
    const file = await old(at('open.md'));
    const { heard } = await watching(file, 'file');
    await ownWrite(file, async () => {
      await fsp.writeFile(file, 'mine');
      await settle(); // the slow part of a save, with the change already on disk
      recheckAll();
      await settle();
    });
    await settle();
    expect(heard).toEqual([]);
    await fsp.writeFile(file, 'theirs');
    await changed(heard);
  });

  it.concurrent('passes a failed save on, and keeps listening', async () => {
    const at = await place();
    const file = await old(at('open.md'));
    const { heard } = await watching(file, 'file');
    await expect(ownWrite(file, () => Promise.reject(new Error('disk full')))).rejects.toThrow('disk full');
    await fsp.writeFile(file, 'theirs');
    await changed(heard);
  });
});

it('keeps one watch for every screen that asks, and lets go when the last leaves or vanishes', () => {
  const counts = new WatchCounts();
  const stop = vi.fn();
  let screens = () => [] as number[];
  const start = vi.fn((s: () => number[]) => { screens = s; return stop; });
  counts.add('k', 1, start); counts.add('k', 1, start); counts.add('k', -2, start);
  expect(start).toHaveBeenCalledTimes(1);
  expect(screens()).toEqual([1, -2]);
  counts.remove('k', 1); counts.remove('k', 99);
  expect(screens()).toEqual([1, -2]);
  counts.drop(1);
  expect(counts.keysOf(-2)).toEqual(['k']);
  expect(stop).not.toHaveBeenCalled();
  counts.remove('k', -2);
  expect(stop).toHaveBeenCalledTimes(1);
});
