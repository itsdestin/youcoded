// The chat feed on one real service: crash states, a rewritten file, a vanished file, two files for one chat, native chats, and the folder watcher in real time.
// (The two-device story is tests/mesh/chat-sync.test.ts.) Synthetic, real-format lines; temp folders only.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cc, native } from './support/store/fixtures';
import { serviceWorld } from './service-world';
import { repWorld } from './replicator-world';
import { tmp } from './helpers';
import { ChatFeed, feedGeneration } from '../../src/main/mesh/chat-feed';
import { copyFor } from '../../src/main/mesh/entry-copy';
import { deriveRootId } from '../../src/main/mesh/replicator/directory';
import * as reportModule from '../../src/main/report-failure';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { vi.restoreAllMocks(); await W?.stopAll(); });

const ID = '5d2c7a10-1b3e-4c88-8a41-9e0f6b2d3c71';
const file = (dir: string, id = ID, proj = '-synthetic-p'): string => { const d = path.join(dir, proj); fs.mkdirSync(d, { recursive: true }); return path.join(d, `${id}.jsonl`); };
const turnLines = (n: number): Buffer[] => [cc.user(`q ${n}`), cc.block(`m${n}`, 'end_turn', 'text'), cc.turnDuration()];
const write = (f: string, ls: Buffer[]): void => fs.writeFileSync(f, Buffer.concat(ls));
const append = (f: string, ls: Buffer[]): void => fs.appendFileSync(f, Buffer.concat(ls));
const notes = (dir: string): string[] => { const d = path.join(dir, 'mesh', 'feed'); return fs.existsSync(d) ? fs.readdirSync(d).filter((n) => n.endsWith('.json')).map((n) => path.join(d, n)) : []; };

async function one() {
  W = serviceWorld(['A']);
  const A = await W.boot('A');
  await A.svc.createSet();
  await W.quiet();
  return A;
}
async function rows(svc: import('../../src/main/mesh/service').MeshService) { return svc.chats(); }
async function bytesOf(svc: import('../../src/main/mesh/service').MeshService, version: string, lines: number): Promise<Buffer> { return Buffer.concat(await svc.chatLines(version, 0, lines)); }

describe('chat feed: crash states leave the store equal to the file, never a duplicate', () => {
  for (const how of ['the progress note is older than the store', 'the progress note is missing', 'the progress note is garbage'] as const) {
    it(how, async () => {
      let A = await one();
      const f = file(A.claudeDir);
      write(f, [...turnLines(1)]);
      await A.svc.chatFeedPoke();
      const oldNote = notes(A.dir).map((p) => [p, fs.readFileSync(p)] as const);
      expect(oldNote.length).toBe(1);
      append(f, [...turnLines(2), ...turnLines(3)]);
      await A.svc.chatFeedPoke();
      const version = (await rows(A.svc))[0].versions[0].version;
      expect((await rows(A.svc))[0].versions[0].lines).toBe(9);
      await W.stop('A');
      // the crash state: what a kill between "lines saved in the store" and "note saved" leaves
      for (const [p, bytes] of oldNote) {
        if (how === 'the progress note is older than the store') fs.writeFileSync(p, bytes);
        else if (how === 'the progress note is missing') fs.rmSync(p);
        else fs.writeFileSync(p, 'not json {{{');
      }
      A = await W.boot('A');
      await A.svc.chatFeedPoke();
      const r = await rows(A.svc);
      expect(r.length).toBe(1);
      expect(r[0].versions.length).toBe(1);                 // the same version: no second copy of the chat
      expect(r[0].versions[0].version).toBe(version);
      expect(r[0].versions[0].lines).toBe(9);                // nothing twice
      expect((await bytesOf(A.svc, version, 9)).equals(fs.readFileSync(f))).toBe(true);
      append(f, turnLines(4));
      await A.svc.chatFeedPoke();
      expect((await rows(A.svc))[0].versions[0].lines).toBe(12);
      expect((await bytesOf(A.svc, version, 12)).equals(fs.readFileSync(f))).toBe(true);
    }, 120_000);
  }
});

describe('chat feed: restarting a chat from its own file (the move\'s last resort)', () => {
  it('starts a new copy that holds every line of the file, and keeps the old copy', async () => {
    const R = await repWorld(['A'], { bound: true }); const A = R.devs.A;
    try {
      const dir = tmp('restart-claude-'); const f = file(dir);
      const feed = new ChatFeed({ dir: path.join(tmp('restart-feed-'), 'feed'), roots: [{ runtime: 'claude-code', dir }], setId: R.setId, self: A.id.deviceId, rep: A.rep as never, store: A.store, watch: false });
      write(f, [...turnLines(1), ...turnLines(2)]);
      await feed.poke();
      append(f, turnLines(3));                                         // the file grows and the feed never looks (wedged)
      expect(await feed.restartFromFile(`claude-code:${ID}`)).toBe(true);
      const lines: number[] = []; for (const w of A.rep.versions()) if (A.rep.describe(w)?.chatId === `claude-code:${ID}`) lines.push((await A.store.head(await A.rep.localId(w))).lines);
      expect(lines.sort()).toEqual([6, 9]);                            // the old copy is still there, and the new one holds the whole file
    } finally { await R.stopAll?.(); }
  });
  // each restart spends one of the chat's 16 generations; retries on a file that did not change must spend nothing
  it('a restart is made once per file state: retries on the unchanged file are refused and spend no generation, so the chat is never given up', async () => {
    const R = await repWorld(['A'], { bound: true }); const A = R.devs.A;
    try {
      const dir = tmp('restart2-claude-'); const f = file(dir);
      const feed = new ChatFeed({ dir: path.join(tmp('restart2-feed-'), 'feed'), roots: [{ runtime: 'claude-code', dir }], setId: R.setId, self: A.id.deviceId, rep: A.rep as never, store: A.store, watch: false, maxGenerations: 4 });
      write(f, [...turnLines(1), ...turnLines(2)]);
      await feed.poke();
      const answers: boolean[] = []; for (let i = 0; i < 20; i++) answers.push(await feed.restartFromFile(`claude-code:${ID}`));
      expect(answers.filter(Boolean).length, 'only the first restart is made').toBe(1);
      const count = (): number => { let n = 0; for (const w of A.rep.versions()) if (A.rep.describe(w)?.chatId === `claude-code:${ID}`) n++; return n; };
      expect(count()).toBe(2);                                          // one new copy, not twenty
      append(f, turnLines(3)); await feed.poke();                       // and the chat is still followed (it would not be after the generations ran out)
      expect(feed.status().faults).toEqual([]);
      expect(await feed.restartFromFile(`claude-code:${ID}`), 'a changed file may be restarted once more').toBe(true);
    } finally { await R.stopAll?.(); }
  });
  // the restart used to run beside the copy loop
  it('a restart while a writer keeps appending leaves the new copy holding every line of the file exactly once', async () => {
    const R = await repWorld(['A'], { bound: true }); const A = R.devs.A;
    try {
      const dir = tmp('restart3-claude-'); const f = file(dir);
      const feed = new ChatFeed({ dir: path.join(tmp('restart3-feed-'), 'feed'), roots: [{ runtime: 'claude-code', dir }], setId: R.setId, self: A.id.deviceId, rep: A.rep as never, store: A.store, watch: false });
      write(f, turnLines(1));
      await feed.poke();
      // WHY bounded (full check under load: the unbounded writer outran the reader and the test never ended): a live writer appends WRITES turns, one per turn of the event loop, then stops; the restarts race it
      const WRITES = 60; let n = 2; let wrote = 0;
      const writer = (async () => { while (wrote < WRITES) { append(f, turnLines(n++)); wrote++; await new Promise((r) => setImmediate(r)); } })();
      const racing = [feed.restartFromFile(`claude-code:${ID}`), feed.poke(), feed.restartFromFile(`claude-code:${ID}`), feed.poke()];
      await Promise.all([writer, ...racing]);
      await feed.poke();
      const heads: Array<{ lines: number; wire: Buffer }> = [];
      for (const w of A.rep.versions()) if (A.rep.describe(w)?.chatId === `claude-code:${ID}`) heads.push({ lines: (await A.store.head(await A.rep.localId(w))).lines, wire: w });
      const best = heads.reduce((m, h) => (h.lines > m.lines ? h : m));
      const total = fs.readFileSync(f).toString('utf8').split('\n').length - 1;
      expect(best.lines, 'the newest copy holds every line of the file').toBe(total);
      const got = Buffer.concat(await A.store.read(await A.rep.localId(best.wire), 0, 0, best.lines) as Buffer[]);
      expect(got.equals(fs.readFileSync(f)), 'byte for byte, nothing twice').toBe(true);
    } finally { await R.stopAll?.(); }
  });
});

describe('chat feed: the sixteen-rewrite stop', () => {
  it('a chat whose file was rewritten too often to follow says so on every device, and stops saying so once it is followed again', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => [A, B].every((d) => d.svc.status().rosterCount >= 3), 'both know both', 60_000);
    const f = file(A.claudeDir);
    const turns = Array.from({ length: 17 }, (_, i) => turnLines(i));
    for (const t of turns) { write(f, t); await A.svc.chatFeedPoke(); }
    const said = async (d: typeof A) => (await rows(d.svc))[0]?.syncStopped === true;
    await W.until(async () => (await said(A)) && (await said(B)), 'both devices say the chat is no longer kept up to date', 30_000);
    write(f, [...turns[15], ...turnLines(100)]);           // the file is an extension of the last copy again
    await A.svc.chatFeedPoke();
    await W.until(async () => !(await said(A)) && !(await said(B)), 'neither says it any more', 30_000);
  }, 300_000);
  // a chat moved there and back for months: the limit is for a file rewritten over and over while the chat stays here, not for its whole life
  it('each "Continue here" is followed by its fresh copy, and the rewrite count starts again there', async () => {
    const R = await repWorld(['A'], { bound: true }); const A = R.devs.A;
    try {
      const dir = tmp('moves-claude-'); const f = file(dir); const chat = `claude-code:${ID}`;
      let fresh: Buffer | null = null;
      const opts = { dir: path.join(tmp('moves-feed-'), 'feed'), roots: [{ runtime: 'claude-code' as const, dir }], setId: R.setId, self: A.id.deviceId, rep: A.rep as never, store: A.store, watch: false, maxGenerations: 3, hostedVersion: async () => fresh };
      let feed = new ChatFeed(opts);
      let held = turnLines(0); write(f, held); await feed.poke();
      const me = A.id.deviceId.toString('hex'); let highest = 0;
      const copy = async (id: string, token: string | null) => { const local = await A.rep.localId(Buffer.from(id, 'hex')); const h = await A.store.head(local); return { id, writer: me, token, generation: feedGeneration(chat, A.rep.describe(Buffer.from(id, 'hex'))?.nonce), local, lines: h.lines, hash: h.hash }; };
      for (let move = 1; move <= 6; move++) {
        const nonce = Buffer.alloc(16, move); const child = deriveRootId(R.setId, chat, A.id.deviceId, nonce);   // stands in for the copy "Continue here" makes
        await A.rep.createVersion({ version: child, chatId: chat, runtime: 'claude-code', parent: null, forkLine: null, forkHash: null, token: null, nonce });
        fresh = child; feed.refollow(chat); await feed.poke();
        expect(feed.versionOf(chat), `move ${move}: written into the fresh copy`).toBe(child.toString('hex'));
        const entry = `takeover-${move}`; const taken = await copy(child.toString('hex'), `${me}:${entry}`);
        held = [...turnLines(move * 10), ...held];                       // rewritten while it is here: the last turn is kept
        write(f, held); await feed.poke();
        const after = feed.versionOf(chat) as string;
        const rewritten = await copy(after, null);
        expect(rewritten.generation, `move ${move}: a higher number than every copy before it`).toBeGreaterThan(highest);
        highest = rewritten.generation;
        const entries = new Map([[entry, { body: { kind: 'takeover', to: me, atLines: taken.lines, atHash: taken.hash } }]]) as never;
        expect((await copyFor(A.store, chat, entry, entries, [taken, rewritten]))?.id, `move ${move}: the chat resumes on the newest copy`).toBe(after);
        feed = new ChatFeed(opts); await feed.poke();                    // the app is closed and opened
        expect(feed.versionOf(chat), `move ${move}: the same copy after a restart`).toBe(after);
      }
      expect(feed.status().faults).toEqual([]);
    } finally { await R.stopAll?.(); }
  });
});

describe('chat feed: a file that stops being an extension', () => {
  it('edited in the middle: the old version stays as it was, the new content is a new version of the same chat, and a restart adds nothing', async () => {
    let A = await one();
    const f = file(A.claudeDir);
    const original = [...turnLines(1), ...turnLines(2)];
    write(f, original);
    await A.svc.chatFeedPoke();
    const v0 = (await rows(A.svc))[0].versions[0].version;
    // same size, one byte changed near the start (a hand edit, or a runtime that rewrote)
    const text = fs.readFileSync(f); const edited = Buffer.from(text); const at = edited.indexOf('q 1'); edited[at + 2] = 0x39;
    fs.writeFileSync(f, edited);
    append(f, turnLines(3));
    await A.svc.chatFeedPoke();
    const r = (await rows(A.svc))[0];
    expect(r.versions.length).toBe(2);
    const old = r.versions.find((v) => v.version === v0)!;
    expect(old.lines).toBe(6);
    expect((await bytesOf(A.svc, v0, 6)).equals(Buffer.concat(original))).toBe(true);       // the old version is exactly what was copied
    const fresh = r.versions.find((v) => v.version !== v0)!;
    expect((await bytesOf(A.svc, fresh.version, fresh.lines)).equals(fs.readFileSync(f))).toBe(true); // the new one is the file as it is now
    expect(W.logs.join('\n')).toContain('chat-rewritten');
    expect(W.logs.join('\n')).not.toContain('q 1');
    await W.stop('A'); A = await W.boot('A'); await A.svc.chatFeedPoke();
    expect((await rows(A.svc))[0].versions.length).toBe(2);
    append(f, turnLines(4)); await A.svc.chatFeedPoke();
    const r2 = (await rows(A.svc))[0];
    expect(r2.versions.length).toBe(2);
    expect(r2.versions.find((v) => v.version === fresh.version)!.lines).toBe(fresh.lines + 3);
  }, 120_000);

  it('shorter than before (truncated) is also a new version, not a lost one', async () => {
    const A = await one();
    const f = file(A.claudeDir);
    write(f, [...turnLines(1), ...turnLines(2)]);
    await A.svc.chatFeedPoke();
    write(f, turnLines(9));
    await A.svc.chatFeedPoke();
    const r = (await rows(A.svc))[0];
    expect(r.versions.map((v) => v.lines).sort()).toEqual([3, 6]);
  }, 120_000);

  it('a file that disappears is NOT a rewrite: nothing is created or removed, and when it returns the chat carries on in the same version', async () => {
    const A = await one();
    const f = file(A.claudeDir);
    const base = [...turnLines(1)];
    write(f, base);
    await A.svc.chatFeedPoke();
    const v = (await rows(A.svc))[0].versions[0].version;
    fs.rmSync(f);
    await A.svc.chatFeedPoke();
    expect((await rows(A.svc))[0].versions.length).toBe(1);
    expect((await bytesOf(A.svc, v, 3)).equals(Buffer.concat(base))).toBe(true);
    write(f, [...base, ...turnLines(2)]);                   // a new file (new inode) with the same beginning
    await A.svc.chatFeedPoke();
    const r = (await rows(A.svc))[0];
    expect(r.versions.length).toBe(1);
    expect(r.versions[0].lines).toBe(6);
  }, 120_000);
});

describe('chat feed: what is and is not a chat', () => {
  // WHY the NEWEST file is the chat's first copy (reviewer round 5: size is no proxy), whichever the folder listing names first. The other file is no longer left behind: when it holds rows the first lacks it is
  // copied as its own copy (a second version of the same chat), so no row stays on this device only.
  const setAge = (f: string, secondsAgo: number): void => { const t = new Date(Date.now() - secondsAgo * 1000); fs.utimesSync(f, t, t); };
  const failures = (): string => W.logs.join('\n');
  const linesOf = async (svc: import('../../src/main/mesh/service').MeshService): Promise<number[]> => (await rows(svc))[0].versions.map((v) => v.lines).sort((x, y) => x - y);
  /** Every version of the chat read back from the store, as whole text, to prove each file's rows are in it. */
  const stored = async (svc: import('../../src/main/mesh/service').MeshService): Promise<string[]> => { const r = (await rows(svc))[0]; return Promise.all(r.versions.map(async (v) => (await bytesOf(svc, v.version, v.lines)).toString('utf8'))); };
  for (const [name, olderDir, newerDir] of [['the newer file is listed second', '-one', '-two'], ['the newer file is listed first', '-two', '-one']] as const) {
    it(`one chat id in two folders, the BIGGER one older (${name}): the newer file is the chat, and the older file's other rows are copied as a second version of it`, async () => {
      const spy = vi.spyOn(reportModule, 'reportFailure');
      const A = await one();
      const fOld = file(A.claudeDir, ID, olderDir); const fNew = file(A.claudeDir, ID, newerDir);
      write(fOld, [...turnLines(1), ...turnLines(2), ...turnLines(3)]);   // bigger, older: rows 4-9 are unique to it
      write(fNew, [...turnLines(1), ...turnLines(9)]);                    // smaller, newer
      setAge(fOld, 600); setAge(fNew, 5);
      await A.svc.chatFeedPoke();
      const r = await rows(A.svc);
      expect(r.length, 'one chat, not two').toBe(1);
      expect(await linesOf(A.svc)).toEqual([6, 9]);
      const texts = await stored(A.svc);
      expect(texts).toContain(fs.readFileSync(fOld, 'utf8'));              // every row of BOTH files is in the store, in each file's own order
      expect(texts).toContain(fs.readFileSync(fNew, 'utf8'));
      expect(A.svc.chatFeedStatus()?.faults).toEqual([]);
      expect(failures()).toContain('"unique":6');
      expect(spy).not.toHaveBeenCalledWith(expect.objectContaining({ what: expect.stringContaining('two files') }));
    }, 120_000);
  }
  it('the second file keeps following its own growth, and both copies survive a restart without a duplicate', async () => {
    let A = await one();
    const f1 = file(A.claudeDir, ID, '-one'); const f2 = file(A.claudeDir, ID, '-two');
    write(f1, [...turnLines(1)]); write(f2, [...turnLines(1), ...turnLines(7)]);
    setAge(f1, 5); setAge(f2, 600);
    await A.svc.chatFeedPoke();
    expect(await linesOf(A.svc)).toEqual([3, 6]);
    append(f2, turnLines(8)); await A.svc.chatFeedPoke();
    expect(await linesOf(A.svc)).toEqual([3, 9]);
    await W.stop('A');
    A = await W.boot('A');
    await A.svc.chatFeedPoke();
    expect(await linesOf(A.svc), 'nothing is copied twice after a restart').toEqual([3, 9]);
  }, 120_000);
  it('one chat id in two identical files: one copy, nothing reported', async () => {
    const spy = vi.spyOn(reportModule, 'reportFailure');
    const A = await one();
    const f1 = file(A.claudeDir, ID, '-one'); const f2 = file(A.claudeDir, ID, '-two');
    const same = turnLines(1); write(f1, same); write(f2, same);
    await A.svc.chatFeedPoke();
    expect(await linesOf(A.svc)).toEqual([3]);
    expect(failures()).toContain('"unique":0');
    expect(spy).not.toHaveBeenCalledWith(expect.objectContaining({ what: expect.stringContaining('two files') }));
  }, 120_000);
  for (const [name, newerIsShort] of [['the newer file is the longer one', false], ['the older file is the longer one', true]] as const) {
    it(`one chat id in two files where one is the first part of the other (${name}): every line is stored and one version is listed`, async () => {
      const A = await one();
      const fShort = file(A.claudeDir, ID, '-one'); const fLong = file(A.claudeDir, ID, '-two');
      const t1 = turnLines(1); write(fShort, t1); write(fLong, [...t1, ...turnLines(2)]);   // (the same bytes for the shared part: every line made here carries its own ids)
      setAge(fShort, newerIsShort ? 5 : 600); setAge(fLong, newerIsShort ? 600 : 5);
      await A.svc.chatFeedPoke();
      // the long file always reaches the store whole. WHY one listed version either way: a copy that is only an older piece of the chat is not a second version
      expect((await stored(A.svc))).toContain(fs.readFileSync(fLong, 'utf8'));
      expect(await linesOf(A.svc)).toEqual([6]);
    }, 120_000);
  }
  it('a second file that is only the first part of the first file, and grows, is compared again from where it was, not from the start, and no more often than every two seconds', async () => {
    const A = await one();
    const f1 = file(A.claudeDir, ID, '-one'); const f2 = file(A.claudeDir, ID, '-two');
    const t1 = turnLines(1); const t2 = turnLines(2); const t3 = turnLines(3);
    write(f1, [...t1, ...t2, ...t3]); write(f2, [...t1]);
    setAge(f1, 5); setAge(f2, 600);
    await A.svc.chatFeedPoke();
    const compared = (): number[] => W.logs.filter((l) => l.includes('chat-in-two-places {')).map((l) => (JSON.parse(l.slice(l.indexOf('{'))) as { compared: number }).compared);
    expect(compared().length).toBe(1);
    const first = compared()[0]; expect(first).toBeGreaterThan(0);
    append(f2, t2);                                           // still the first part of the other file; changed again at once
    await A.svc.chatFeedPoke();
    expect(compared().length, 'not compared again within two seconds').toBe(1);
    await W.elapse(3_000, 500);
    await A.svc.chatFeedPoke();
    expect(compared().length).toBe(2);
    expect(compared()[1], 'only the new tail was read').toBe(fs.statSync(f2).size - first);
    expect(await linesOf(A.svc), 'a first part adds nothing: one copy').toEqual([9]);
  }, 120_000);
  it('when the first file is rewritten (compacted) so it no longer holds the second file\'s rows, the second file is followed, not remembered as "adds nothing"', async () => {
    const A = await one();
    const f1 = file(A.claudeDir, ID, '-one'); const f2 = file(A.claudeDir, ID, '-two');
    const t1 = turnLines(1); const t2 = turnLines(2); const t3 = turnLines(3); const other = turnLines(9);
    write(f1, [...t1, ...t2, ...t3]); write(f2, [...t1]);
    setAge(f1, 5); setAge(f2, 600);
    await A.svc.chatFeedPoke();
    const kept = (): boolean[] => W.logs.filter((l) => l.includes('chat-in-two-places {')).map((l) => (JSON.parse(l.slice(l.indexOf('{'))) as { kept: boolean }).kept);
    expect(kept()).toEqual([false]);                                 // the second file is a first part of the first: it adds nothing
    // the first file is replaced by a compacted one (a new file in its place) whose rows no longer include the second file's
    const tmpF = `${f1}.new`; write(tmpF, [...other, ...t3]); fs.renameSync(tmpF, f1); setAge(f1, 3);
    append(f2, t2);                                                  // and the second file changed, so it is looked at again
    await W.elapse(3_000, 500);
    await A.svc.chatFeedPoke();
    await vi.waitFor(async () => { expect(kept().includes(true)).toBe(true); }, { timeout: 20_000 });
  }, 120_000);
  it('the first file is changed in the middle in place (same file, same size, same first and last bytes): the second file is followed, not remembered as "adds nothing"', async () => {
    const A = await one();
    const f1 = file(A.claudeDir, ID, '-one'); const f2 = file(A.claudeDir, ID, '-two');
    const turns: Buffer[] = []; for (let i = 1; i <= 700; i++) turns.push(...turnLines(i));   // well over 128 KiB, so the first and last 64 KiB do not cover the middle
    const extra = turnLines(701);
    write(f1, [...turns, ...extra]); write(f2, turns);
    setAge(f1, 5); setAge(f2, 600);
    await A.svc.chatFeedPoke();
    const kept = (): boolean[] => W.logs.filter((l) => l.includes('chat-in-two-places {')).map((l) => (JSON.parse(l.slice(l.indexOf('{'))) as { kept: boolean }).kept);
    expect(kept()).toEqual([false]);
    // one character in the MIDDLE of the first file changes in place: the inode, the size and both ends stay, so only the modified time tells
    const text = fs.readFileSync(f1, 'utf8'); const at = text.indexOf('q 350"') + 4;   // the 0 of "q 350" becomes 9: same length
    const fd = fs.openSync(f1, 'r+'); fs.writeSync(fd, '9', at); fs.closeSync(fd);
    setAge(f1, 3);
    append(f2, extra);                                                // the second file changed, so it is looked at again
    await W.elapse(3_000, 500);
    await A.svc.chatFeedPoke();
    await vi.waitFor(async () => { expect(kept().includes(true)).toBe(true); }, { timeout: 20_000 });
  }, 120_000);
  it('a change in the middle of the first file that keeps its size AND its modified time is still noticed (small samples across the compared part)', async () => {
    const A = await one();
    const f1 = file(A.claudeDir, ID, '-one'); const f2 = file(A.claudeDir, ID, '-two');
    const turns: Buffer[] = []; for (let i = 1; i <= 700; i++) turns.push(...turnLines(i));
    const extra = turnLines(701);
    write(f1, [...turns, ...extra]); write(f2, turns);
    setAge(f1, 5); setAge(f2, 600);
    await A.svc.chatFeedPoke();
    const kept = (): boolean[] => W.logs.filter((l) => l.includes('chat-in-two-places {')).map((l) => (JSON.parse(l.slice(l.indexOf('{'))) as { kept: boolean }).kept);
    expect(kept()).toEqual([false]);
    const before = fs.statSync(f1); const upTo = fs.statSync(f2).size;
    const off = Math.floor(upTo * 4 / 8) + 10;                         // inside the 4th sample
    const fd = fs.openSync(f1, 'r+'); const one1 = Buffer.alloc(1); fs.readSync(fd, one1, 0, 1, off); fs.writeSync(fd, Buffer.from(one1[0] === 0x7a ? 'y' : 'z'), 0, 1, off); fs.closeSync(fd);
    fs.utimesSync(f1, before.atime, before.mtime);                     // the modified time is put back
    append(f2, extra);
    await W.elapse(3_000, 500);
    await A.svc.chatFeedPoke();
    await vi.waitFor(async () => { expect(kept().includes(true)).toBe(true); }, { timeout: 20_000 });
  }, 120_000);
  it('hasChatFile: true for a chat with a file, false for one the feed has not seen once it has looked, and a device with no set has no feed and answers false', async () => {
    const A = await one();
    write(file(A.claudeDir, ID, '-one'), turnLines(1));
    await A.svc.chatFeedPoke();
    expect(A.svc.hasChatFile(`claude-code:${ID}`)).toBe(true);
    expect(A.svc.hasChatFile('claude-code:00000000-0000-4000-8000-000000000000')).toBe(false);
    const lone = serviceWorld(['Z']); const Z = await lone.boot('Z');
    expect(Z.svc.hasChatFile('claude-code:whatever')).toBe(false);
    await lone.stop('Z');
  }, 120_000);
  it('one chat id in two files of the same size and time but different rows: both are copied, never taken as the same copy', async () => {
    const A = await one();
    const f1 = file(A.claudeDir, ID, '-one'); const f2 = file(A.claudeDir, ID, '-two');
    const base = turnLines(1); write(f1, base);
    const text = fs.readFileSync(f1, 'utf8'); const i = text.indexOf('"type"') + 20;
    fs.writeFileSync(f2, text.slice(0, i) + (text[i] === 'z' ? 'y' : 'z') + text.slice(i + 1));   // one character different, same length
    const t = new Date(Date.now() - 60_000); fs.utimesSync(f1, t, t); fs.utimesSync(f2, t, t);
    await A.svc.chatFeedPoke();
    expect(failures()).not.toContain('"unique":0');
    expect(await linesOf(A.svc)).toEqual([3, 3]);
    expect(new Set(await stored(A.svc)).size).toBe(2);
  }, 120_000);
  it('two files with a difference in the MIDDLE of a big shared part (same size, same first and last bytes): both are copied', async () => {
    const A = await one();
    const f1 = file(A.claudeDir, ID, '-one'); const f2 = file(A.claudeDir, ID, '-two');
    const lines = [...turnLines(1), ...turnLines(2), ...turnLines(3), ...turnLines(4)];
    write(f1, lines);
    const text = fs.readFileSync(f1, 'utf8'); const mid = text.indexOf('m3');   // a word inside the third turn
    fs.writeFileSync(f2, text.slice(0, mid) + 'X' + text.slice(mid + 1));
    const t = new Date(Date.now() - 60_000); fs.utimesSync(f1, t, t); fs.utimesSync(f2, t, t);
    await A.svc.chatFeedPoke();
    expect(await linesOf(A.svc)).toEqual([12, 12]);
  }, 120_000);
  describe('two files that are too big to compare line by line (the limits are lowered for the test)', () => {
    const small = { feedCompareMaxBytes: 200 };
    const bootSmall = async (extra: object) => { W = serviceWorld(['A']); const A = await W.boot('A', extra); await A.svc.createSet(); await W.quiet(); return A; };
    it('different rows over the byte limit: both are kept as copies (nothing is dropped because it could not be compared)', async () => {
      const A = await bootSmall(small);
      const f1 = file(A.claudeDir, ID, '-one'); const f2 = file(A.claudeDir, ID, '-two');
      write(f1, [...turnLines(1), ...turnLines(2)]); write(f2, [...turnLines(1), ...turnLines(3)]);
      setAge(f1, 5); setAge(f2, 600);
      await A.svc.chatFeedPoke();
      expect(failures()).toContain('"unique":-1');
      expect(await linesOf(A.svc)).toEqual([6, 6]);
      expect(new Set(await stored(A.svc)).size).toBe(2);
    }, 120_000);
    it('different rows over the line limit: both are kept as copies', async () => {
      const A = await bootSmall({ feedCompareMaxLines: 4 });
      const f1 = file(A.claudeDir, ID, '-one'); const f2 = file(A.claudeDir, ID, '-two');
      write(f1, [...turnLines(1), ...turnLines(2)]); write(f2, [...turnLines(1), ...turnLines(3)]);
      setAge(f1, 5); setAge(f2, 600);
      await A.svc.chatFeedPoke();
      expect(failures()).toContain('"unique":-1');
      expect(await linesOf(A.svc)).toEqual([6, 6]);
    }, 120_000);
    it('identical, and first-part, pairs over the limits are still told apart exactly (one copy, no doubling of a huge chat)', async () => {
      const A = await bootSmall({ ...small, feedCompareMaxLines: 4 });
      const f1 = file(A.claudeDir, ID, '-one'); const f2 = file(A.claudeDir, ID, '-two');
      const same = [...turnLines(1), ...turnLines(2)]; write(f1, same); write(f2, same);
      await A.svc.chatFeedPoke();
      expect(await linesOf(A.svc)).toEqual([6]);
      const id2 = '6e1a2c44-0a7d-4b0e-9c33-1f5d2b8a7e90';
      const g1 = file(A.claudeDir, id2, '-one'); const g2 = file(A.claudeDir, id2, '-two');
      const u1 = turnLines(1); write(g1, u1); write(g2, [...u1, ...turnLines(2)]);
      setAge(g1, 600); setAge(g2, 5);
      await A.svc.chatFeedPoke();
      const r = (await rows(A.svc)).find((x) => x.chatId.endsWith(id2))!;
      expect(r.versions.map((v) => v.lines)).toEqual([6]);
    }, 120_000);
  });

  it('only top-level .jsonl files are chats; subagent folders, other files and links are left alone', async () => {
    const A = await one();
    const dir = path.join(A.claudeDir, '-synthetic-p'); fs.mkdirSync(path.join(dir, ID, 'subagents'), { recursive: true });
    write(path.join(dir, ID, 'subagents', 'agent-1.jsonl'), turnLines(1));
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
    const target = path.join(A.dir, 'outside.jsonl'); write(target, turnLines(1));
    fs.symlinkSync(target, path.join(dir, 'linked.jsonl'));
    await A.svc.chatFeedPoke();
    expect(await rows(A.svc)).toEqual([]);
  }, 120_000);

  it('a native chat (YouCoded\'s own sessions folder) is copied under its own provider id', async () => {
    const A = await one();
    const d = path.join(A.nativeDir, '-synthetic-p'); fs.mkdirSync(d, { recursive: true });
    const lines = [native.header(), native.user('hi'), native.text('hello'), native.complete()];
    write(path.join(d, 's-77.jsonl'), lines);
    await A.svc.chatFeedPoke();
    const r = (await rows(A.svc))[0];
    expect(r.chatId).toBe('native:s-77');
    expect(r.runtime).toBe('native');
    expect(r.versions[0].lines).toBe(4);
  }, 120_000);

  it('an empty folder and a missing folder do nothing and make no files', async () => {
    const A = await one();
    fs.rmSync(A.nativeDir, { recursive: true });
    await A.svc.chatFeedPoke();
    expect(await rows(A.svc)).toEqual([]);
    expect(notes(A.dir)).toEqual([]);
    expect(A.svc.chatFeedStatus()?.faults).toEqual([]);
  }, 120_000);
});

describe('chat feed: the folder watcher, in real time', () => {
  it('a chat written (and then grown) is in the store within 2 real seconds with no poke', async () => {
    W = serviceWorld(['A'], { real: true, feedWatch: true });
    const A = await W.boot('A');
    await A.svc.createSet();
    await new Promise((r) => setTimeout(r, 300));
    const f = file(A.claudeDir);
    const t0 = performance.now();
    write(f, turnLines(1));
    const until = async (n: number): Promise<number> => { for (;;) { const r = await rows(A.svc); if (r[0]?.versions[0].lines === n) return performance.now() - t0; if (performance.now() - t0 > 6000) throw new Error(`not at ${n} lines after 6 s`); await new Promise((x) => setTimeout(x, 20)); } };
    const first = await until(3);
    expect(first).toBeLessThan(2000);
    append(f, turnLines(2));
    expect(await until(6) - first).toBeLessThan(2000);
  }, 60_000);
});
