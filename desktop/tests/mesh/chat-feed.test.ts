// The chat feed on one real service: crash states, a rewritten file, a vanished file, two files for one chat, native chats, and the folder watcher in real time.
// (The two-device story is tests/mesh/chat-sync.test.ts.) Synthetic, real-format lines; temp folders only.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cc, native } from '../../src/main/mesh/store/fixtures';
import { serviceWorld } from './service-world';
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
  // WHY the NEWEST file (reviewer round 5: size is no proxy), whichever the folder listing names first; a failure is raised whenever the file left out holds rows the copied one lacks
  const setAge = (f: string, secondsAgo: number): void => { const t = new Date(Date.now() - secondsAgo * 1000); fs.utimesSync(f, t, t); };
  const failures = (): string => W.logs.join('\n');
  for (const [name, olderDir, newerDir] of [['the newer file is listed second', '-one', '-two'], ['the newer file is listed first', '-two', '-one']] as const) {
    it(`one chat id in two folders, the BIGGER one older (${name}): the newer file is copied, and the older one's rows that are not copied are reported`, async () => {
      const spy = vi.spyOn(reportModule, 'reportFailure');
      const A = await one();
      const fOld = file(A.claudeDir, ID, olderDir); const fNew = file(A.claudeDir, ID, newerDir);
      write(fOld, [...turnLines(1), ...turnLines(2), ...turnLines(3)]);   // bigger, older: rows 4-9 are unique to it
      write(fNew, [...turnLines(1), ...turnLines(9)]);                    // smaller, newer
      setAge(fOld, 600); setAge(fNew, 5);
      await A.svc.chatFeedPoke();
      const r = await rows(A.svc);
      expect(r.length).toBe(1);
      expect(r[0].versions[0].lines).toBe(6);                              // the newer file
      expect(failures()).toContain('"unique":6');
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ where: 'mesh.chat-feed', what: expect.stringContaining('two files') }));
    }, 120_000);
  }
  it('one chat id in two identical files: one is copied and nothing is reported as withheld', async () => {
    const spy = vi.spyOn(reportModule, 'reportFailure');
    const A = await one();
    const f1 = file(A.claudeDir, ID, '-one'); const f2 = file(A.claudeDir, ID, '-two');
    const same = turnLines(1); write(f1, same); write(f2, same);
    await A.svc.chatFeedPoke();
    expect((await rows(A.svc))[0].versions[0].lines).toBe(3);
    expect(failures()).toContain('"unique":0');
    expect(spy).not.toHaveBeenCalledWith(expect.objectContaining({ what: expect.stringContaining('two files') }));
  }, 120_000);

  it('one chat id in two files of the same size and time but different rows: the rows that are not copied are reported, not taken as the same copy', async () => {
    const spy = vi.spyOn(reportModule, 'reportFailure');
    const A = await one();
    const f1 = file(A.claudeDir, ID, '-one'); const f2 = file(A.claudeDir, ID, '-two');
    const base = turnLines(1); write(f1, base);
    const text = fs.readFileSync(f1, 'utf8'); const i = text.indexOf('"type"') + 20;
    fs.writeFileSync(f2, text.slice(0, i) + (text[i] === 'z' ? 'y' : 'z') + text.slice(i + 1));   // one character different, same length
    const t = new Date(Date.now() - 60_000); fs.utimesSync(f1, t, t); fs.utimesSync(f2, t, t);
    await A.svc.chatFeedPoke();
    expect(failures()).not.toContain('"unique":0');
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ what: expect.stringContaining('two files') }));
  }, 120_000);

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
