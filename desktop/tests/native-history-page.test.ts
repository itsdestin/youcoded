// A built-in chat's history page is read from the END of its file (SessionStore.readPageAsync), so opening or
// scrolling a long chat costs one page, and gives the same turns as reading everything did.
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NativeHome } from '../src/main/native-home';
import { SessionStore } from '../src/main/harness/session-store';
import { createTranscriptPager } from '../src/main/transcript-pager';
import type { TranscriptEvent } from '../src/shared/types';

const SID = 's-page';
const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function setup(lines: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-page-'));
  dirs.push(dir);
  const home = new NativeHome(dir);
  const store = new SessionStore(home);
  const file = store.transcriptPath(SID, dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join(''));
  return { dir, store };
}

const line = (o: unknown) => JSON.stringify(o) + '\n';
const header = line({ v: 1, sessionId: SID });
const ev = (type: string, uuid: string, text = '') => line({ type, uuid, sessionId: SID, timestamp: 1, data: { text } });
const turn = (i: number, text = `reply ${i}`) => ev('user-message', `u${i}`, `ask ${i}`) + ev('assistant-text', `a${i}`, text) + ev('turn-complete', `c${i}`);

/** What paging the whole file in memory gave: the last `turns` user turns before the previous page. */
function cut(all: TranscriptEvent[], end: number, turns: number): number {
  let seen = 0;
  for (let i = end - 1; i >= 0; i--) if (all[i].type === 'user-message' && ++seen === turns) return i;
  return 0;
}

async function expectSamePages(lines: string[], turns: number) {
  const { dir, store } = setup(lines);
  const all = await store.readEventsAsync(SID, dir);
  let before: number | null = null;
  let end = all.length;
  for (let guard = 0; guard < 200; guard++) {
    const page: { events: TranscriptEvent[]; start: number | null } = await store.readPageAsync(SID, dir, before, turns);
    const from = cut(all, end, turns);
    expect(page.events).toEqual(all.slice(from, end));
    expect(page.start !== null).toBe(from > 0);
    if (page.start === null) return;
    before = page.start;
    end = from;
  }
  throw new Error('never reached the start');
}

describe('SessionStore.readPageAsync', () => {
  it('pages like a whole-file read: exact multiples, junk, repeats, multibyte text and lines longer than a read block', async () => {
    const turns = Array.from({ length: 12 }, (_, i) => turn(i));
    await expectSamePages([header, ...turns], 4);
    await expectSamePages([header, ...turns], 30);
    await expectSamePages([header], 4);
    await expectSamePages([], 4);
    await expectSamePages([
      header, ev('session-context', 'pre'), turn(0, 'é€😀'.repeat(200_000)), 'not json\n', '\n', line({ noType: 1 }),
      turn(1), ev('assistant-text', 'a1', 'written twice'), turn(2, 'x'.repeat(700_000)), turn(3),
      // A line still being written: skipped, not thrown on.
      '{"type":"assistant-text","uu',
    ], 2);
    // The last line has no newline yet but is whole: kept.
    await expectSamePages([header, turn(0), ev('user-message', 'u9').trimEnd()], 30);
  });

  it('an `end` past the file and a missing file are empty', async () => {
    const { dir, store } = setup([header, turn(0)]);
    expect(await store.readPageAsync(SID, dir, 10_000, 30)).toEqual({ events: [], start: null });
    expect(await store.readPageAsync('nope', dir, null, 30)).toEqual({ events: [], start: null });
  });

  it('one page of a long chat reads about one page of bytes, not the file', async () => {
    const lines = [header, ...Array.from({ length: 4000 }, (_, i) => turn(i, 'y'.repeat(2000)))];
    const { dir, store } = setup(lines); // about 9 MB
    let bytes = 0;
    const open = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementation((async (...args: Parameters<typeof open>) => {
      const fh = await open(...args);
      const read = fh.read.bind(fh) as (...a: unknown[]) => Promise<{ bytesRead: number }>;
      (fh as unknown as { read: unknown }).read = async (...a: unknown[]) => { const r = await read(...a); bytes += r.bytesRead; return r; };
      return fh;
    }) as typeof fs.promises.open);
    const page = await store.readPageAsync(SID, dir, null, 30);
    expect(page.events.filter((e) => e.type === 'user-message')).toHaveLength(30);
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThan(600_000);
  });
});

describe('transcript pager, built-in chats', () => {
  it('continues a cursor in the kind it was made: byte position or index', async () => {
    let byBytes: true | undefined = true;
    const asked: unknown[][] = [];
    const nativeHost = {
      isLive: () => true, isIdle: () => true,
      getHistoryPageAsync: async (...args: unknown[]) => { asked.push(args.slice(1)); return { events: [], nextIndex: 7, hasMore: true, byBytes }; },
    };
    const pager = createTranscriptPager({ nativeHost, agy: {}, transcriptWatcher: {}, sessionManager: {} } as never);
    const first = await pager.page({ sessionId: SID, beforeCursor: null });
    await pager.page({ sessionId: SID, beforeCursor: first.cursor });
    byBytes = undefined;
    const indexed = await pager.page({ sessionId: SID, beforeCursor: null });
    await pager.page({ sessionId: SID, beforeCursor: indexed.cursor });
    expect(asked.map((a) => [a[0], !!a[1]])).toEqual([[null, false], [7, true], [null, false], [7, false]]);
  });
});
